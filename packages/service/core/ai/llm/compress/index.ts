import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { countGptMessagesTokens, countPromptTokens } from '../../../../common/string/tiktoken';
import {
  ACTIVE_PLAN_END_TAG,
  ACTIVE_PLAN_START_TAG,
  APPROX_CHARS_PER_TOKEN,
  CHECKPOINT_OUTPUT_TARGET_RATIO,
  CONTEXT_CHECKPOINT_END_TAG,
  CONTEXT_CHECKPOINT_START_TAG,
  MERGED_COMPRESSION_MAX_ROUNDS,
  REQUEST_CHECKPOINT_COMPLETION_ACCEPT_CONTEXT_RATIO,
  SOURCE_ANCHOR_APPEND_MAX_COUNT,
  SOURCE_ANCHOR_APPEND_SKIP_RATIO,
  TOOL_RESPONSE_DIRECT_RETURN_CONTEXT_RATIO,
  TOOL_RESPONSE_LIGHT_PROCESS_CONTEXT_RATIO,
  calculateCompressionThresholds,
  getCompressionTokenLimit
} from './constants';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type { CreateLLMResponseProps } from '../request';
import { createLLMResponse } from '../request';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import {
  getCompressLargeContentPrompt,
  getCompressLargeContentUserPrompt,
  getCompressRequestMessagesPrompt,
  getCompressRequestMessagesUserPrompt,
  extractExactAnchors
} from './prompt';
import type { AgentToolOutputSpillMetadata } from '../agentLoop/domain/systemTool/toolOutput/store';
import { calculateContextBudget } from './budget';
import {
  buildBoundedCheckpointUserPrompt,
  sanitizeCheckpointTailForPersistence,
  shrinkContentToTokenBudget,
  splitPrefixAndRetainedTail,
  truncateContentByHeadTail
} from './checkpoint';
import { buildEmergencyFallbackCheckpoint, formatActiveToolOutputRefsBlock } from './overflow';
import {
  buildHeadTailTextPreview,
  summarizeJsonStructure,
  type ToolResponseCompressionKind
} from './toolResponse';
import type { ContextCheckpointValueType } from '@fastgpt/global/core/chat/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import { isStopRequested } from '../../../../common/system/abort';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';

const logger = getLogger(LogCategories.MODULE.AI.LLM_COMPRESS);

// LLM 可能会输出 markdown 代码块，或忘记补外层标签；入库前统一规整为一个可识别的 tagged string。
const normalizeContextCheckpointContent = (content: string) => {
  const trimmed = content.trim();
  if (!trimmed) return;

  const withoutFence = trimmed
    .replace(/^```(?:markdown|md|text)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const startIndex = withoutFence.indexOf(CONTEXT_CHECKPOINT_START_TAG);
  const endIndex = withoutFence.indexOf(CONTEXT_CHECKPOINT_END_TAG);
  if (startIndex >= 0 && endIndex > startIndex) {
    // 如果模型已经返回标签，只保留第一段完整 checkpoint，避免前后解释文字进入历史。
    return withoutFence.slice(startIndex, endIndex + CONTEXT_CHECKPOINT_END_TAG.length).trim();
  }

  return `${CONTEXT_CHECKPOINT_START_TAG}\n${withoutFence}\n${CONTEXT_CHECKPOINT_END_TAG}`;
};

/**
 * LLM 偶尔会把长文本压成过短的泛化摘要，导致原文标签和关键事实丢失。
 *
 * 只有当输出明显低于预算时，才追加一小段原文 head-tail 摘录；这样既不依赖数据集期望，
 * 也能在生产场景里给后续模型保留可定位的原始标签、字段和结论片段。
 */
const appendSourceExcerptForUnderfilledCompression = async ({
  compressed,
  source,
  sourceTokens,
  tokenLimit
}: {
  compressed: string;
  source: string;
  sourceTokens: number;
  tokenLimit: number;
}) => {
  const targetLimit = Math.max(1, Math.floor(tokenLimit * 0.75));
  const compressedTokens = await countPromptTokens(compressed, { source: 'agent_compression' });
  if (compressedTokens >= Math.floor(targetLimit * 0.45)) return compressed;

  const remainingTokens = targetLimit - compressedTokens;
  if (remainingTokens < 120 || sourceTokens <= tokenLimit) return compressed;

  const sourceExcerpt = truncateContentByHeadTail({
    content: source,
    compressedTokenLimit: Math.floor(remainingTokens * 0.85),
    currentTokens: sourceTokens
  });
  const candidate = [
    compressed.trim(),
    'Source excerpts for exact labels and facts:',
    sourceExcerpt
  ]
    .filter(Boolean)
    .join('\n\n');

  return shrinkContentToTokenBudget({
    content: candidate,
    tokenLimit: targetLimit
  });
};

/**
 * 在压缩结果还有预算余量时，确定性追加原文结构标签。
 *
 * LLM 摘要容易保留语义但漏掉标题、字段、编号、路径这类 exact key；这些信息可以用代码从原文里
 * 稳定抽取并追加。这里只在预算明显有余量时追加，避免为了保 key 反向吃掉过多压缩收益。
 */
const appendSourceAnchorsWithinBudget = async ({
  compressed,
  source,
  tokenLimit
}: {
  compressed: string;
  source: string;
  tokenLimit: number;
}) => {
  const targetLimit = Math.max(1, Math.floor(tokenLimit * 0.96));
  const appendStartLimit = Math.max(1, Math.floor(tokenLimit * SOURCE_ANCHOR_APPEND_SKIP_RATIO));
  const current = compressed.trim();
  const currentTokens = await countPromptTokens(current, { source: 'agent_compression' });
  if (currentTokens >= appendStartLimit) return current;

  const anchors = extractExactAnchors(source, SOURCE_ANCHOR_APPEND_MAX_COUNT).filter(
    (anchor) => !current.toLowerCase().includes(anchor.toLowerCase())
  );
  if (anchors.length === 0) return current;

  const selectedAnchors: string[] = [];
  for (const anchor of anchors) {
    const candidateAnchors = [...selectedAnchors, anchor];
    const candidate = [
      current,
      'Source labels / exact anchors:',
      candidateAnchors.map((item) => `- ${item}`).join('\n')
    ].join('\n\n');
    const candidateTokens = await countPromptTokens(candidate, { source: 'agent_compression' });
    if (candidateTokens > targetLimit) break;

    selectedAnchors.push(anchor);
  }

  if (selectedAnchors.length === 0) return current;

  return [
    current,
    'Source labels / exact anchors:',
    selectedAnchors.map((item) => `- ${item}`).join('\n')
  ]
    .join('\n\n')
    .trim();
};

/**
 * 对中等大小工具响应做本地轻量精简。
 *
 * 这个阶段不调用 LLM，只做结构化 JSON 精简和低语义噪声清理；目标是减少上下文占用，同时避免
 * 对 20%~50% context 的工具结果做高成本压缩或过度摘要。
 */
const lightProcessToolResponse = async ({
  response,
  targetTokenLimit,
  includeRecordSamples = false
}: {
  response: string;
  targetTokenLimit: number;
  includeRecordSamples?: boolean;
}): Promise<{
  processed: string;
  compressionKind: ToolResponseCompressionKind;
  isLossy: boolean;
  sourceFormat: 'json' | 'text';
}> => {
  try {
    const parsed = JSON.parse(response);
    if (parsed !== null && typeof parsed === 'object') {
      const compressed = JSON.stringify(parsed);
      const compressedTokens = await countPromptTokens(compressed, { source: 'agent_compression' });
      if (compressedTokens <= targetTokenLimit) {
        return {
          processed: compressed,
          compressionKind: 'json_minify',
          isLossy: false,
          sourceFormat: 'json'
        };
      }

      const structuralSummary = summarizeJsonStructure({
        compressedTokenLimit: targetTokenLimit,
        value: parsed,
        includeRecordSamples
      });
      const structuralSummaryTokens = await countPromptTokens(structuralSummary, {
        source: 'agent_compression'
      });
      if (
        structuralSummaryTokens <= targetTokenLimit &&
        structuralSummaryTokens < compressedTokens
      ) {
        return {
          processed: structuralSummary,
          compressionKind: 'json_summary',
          isLossy: true,
          sourceFormat: 'json'
        };
      }

      return {
        processed: compressed,
        compressionKind: 'json_minify',
        isLossy: false,
        sourceFormat: 'json'
      };
    }
  } catch {
    // Non-JSON tool responses continue through text cleanup.
  }

  const cleaned = response
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '[$1]')
    .replace(/https?:\/\/[^\s"'(),}\]]+/gi, '')
    .replace(/\b[a-zA-Z0-9+\/]{100,}={0,2}\b/g, '[BASE64_DATA]')
    .replace(/[\/\w\-_]+\/[\w\-_]+\.\w+/g, (match) => {
      const parts = match.split('/');
      return parts[parts.length - 1];
    })
    .replace(/\b[a-f0-9]{32,}\b/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    processed: cleaned,
    compressionKind: cleaned !== response ? 'text_cleanup' : 'none',
    isLossy: cleaned !== response,
    sourceFormat: 'text'
  };
};

/**
 * 统计一次真实请求上下文 token。
 *
 * request messages 压缩只会改写 messages，但模型请求仍然会携带 tools schema；因此所有触发判断、
 * 压缩后校验和缓存基线都必须把 tools 一起计入。
 */
const countRequestMessagesTokens = ({
  messages,
  tools
}: {
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
}) =>
  countGptMessagesTokens({
    source: 'agent_compression',
    messages,
    ...(tools?.length ? { tools } : {})
  });

const createContextCheckpointMessage = (
  content: ContextCheckpointValueType
): ChatCompletionMessageParam => ({
  role: ChatCompletionRequestMessageRoleEnum.User,
  content,
  // checkpoint 是给下一轮模型看的历史上下文注入，不作为普通消息展示。
  hideInUI: true
});

/**
 * 将运行时 active plan、活跃工具快照引用清单与模型生成的 checkpoint 合并成唯一的隐藏上下文消息。
 * 确定性状态均放在 checkpoint 前部，避免摘要模型改写步骤 ID、状态、备注或 spillId。
 */
const createCompressedContextContent = ({
  activePlan,
  activeSpillRefs,
  checkpointContent
}: {
  activePlan?: AgentPlanType;
  activeSpillRefs?: readonly AgentToolOutputSpillMetadata[];
  checkpointContent: ContextCheckpointValueType;
}): ContextCheckpointValueType => {
  const parts: string[] = [];

  if (activePlan) {
    // 避免 plan 字段中的同名闭合标签提前结束结构；转义后的内容仍是合法 JSON。
    const serializedActivePlan = JSON.stringify(activePlan, null, 2).replaceAll(
      ACTIVE_PLAN_END_TAG,
      '<\\/active_plan>'
    );
    parts.push([ACTIVE_PLAN_START_TAG, serializedActivePlan, ACTIVE_PLAN_END_TAG].join('\n'));
  }

  const spillRefsBlock = formatActiveToolOutputRefsBlock(activeSpillRefs);
  if (spillRefsBlock) {
    parts.push(spillRefsBlock);
  }

  parts.push(checkpointContent);
  return parts.join('\n');
};

const getRequestCheckpointOutputTargetTokens = (maxContext: number) =>
  getCompressionTokenLimit(maxContext, CHECKPOINT_OUTPUT_TARGET_RATIO);

const getToolResponseCompressionLimits = ({ maxContext }: { maxContext: number }) => {
  const directReturnTokenLimit = getCompressionTokenLimit(
    maxContext,
    TOOL_RESPONSE_DIRECT_RETURN_CONTEXT_RATIO
  );

  return {
    // 原始结果不超过 20% context 时不处理；LLM 压缩目标也默认回到这个预算。
    directReturnTokenLimit,
    lightProcessTokenLimit: getCompressionTokenLimit(
      maxContext,
      TOOL_RESPONSE_LIGHT_PROCESS_CONTEXT_RATIO
    ),
    llmCompressedTokenLimit: directReturnTokenLimit
  };
};

/**
 * 压缩对话历史。
 *
 * 触发判断基于完整请求上下文（messages + tools schema）；真正压缩时只折叠非 system/developer
 * 历史，system/developer 原样保留在最终请求前部。
 */
export const compressRequestMessages = async ({
  activePlan,
  activeSpillRefs,
  getCheckpointContext,
  checkIsStopping,
  signal,
  messageTokens: cachedMessageTokens,
  messages,
  model,
  maxTokens,
  reasoningEffort,
  tools,
  userKey,
  teamId,
  retainTail = false,
  force = false,
  aggressive = false
}: {
  activePlan?: AgentPlanType;
  activeSpillRefs?: readonly AgentToolOutputSpillMetadata[];
  getCheckpointContext?: () => Promise<string>;
  checkIsStopping?: CreateLLMResponseProps['isAborted'];
  signal?: AbortSignal;
  messageTokens?: number;
  messages: ChatCompletionMessageParam[];
  model: LLMModelDataType;
  maxTokens?: number;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  tools?: ChatCompletionTool[];
  userKey?: OpenaiAccountType;
  teamId: string;
  retainTail?: boolean;
  force?: boolean;
  aggressive?: boolean;
}): Promise<{
  messages: ChatCompletionMessageParam[];
  messageTokens?: number;
  usage?: ChatNodeUsageType;
  requestIds?: string[];
  contextCheckpoint?: ContextCheckpointValueType;
  contextCheckpointTail?: ChatCompletionMessageParam[];
}> => {
  if (!messages || messages.length === 0) {
    return {
      messages
    };
  }

  // system/developer 是当前请求的稳定指令，不参与 checkpoint 压缩，只在最终 messages 前置保留。
  const [systemMessages, otherMessages]: [
    ChatCompletionMessageParam[],
    ChatCompletionMessageParam[]
  ] = [[], []];
  messages.forEach((message) => {
    if (
      message.role === ChatCompletionRequestMessageRoleEnum.System ||
      message.role === ChatCompletionRequestMessageRoleEnum.Developer
    ) {
      systemMessages.push(message);
    } else {
      otherMessages.push(message);
    }
  });

  // 触发阈值按完整请求上下文判断；压缩内容仍只包含非 system/developer 历史。
  // system/developer 和 tools schema 虽然不参与 checkpoint 压缩，但会真实占用模型上下文。
  const messageTokens =
    cachedMessageTokens ??
    (await countRequestMessagesTokens({
      messages,
      tools
    }));

  if (otherMessages.length === 0) {
    return {
      messages,
      messageTokens
    };
  }

  const thresholds = calculateCompressionThresholds(model.config.maxContext).messages;
  const contextBudget = calculateContextBudget({
    maxContext: model.config.maxContext,
    maxTokens,
    maxResponse: model.config.maxResponse
  });
  const effectiveThreshold =
    retainTail || maxTokens !== undefined
      ? contextBudget.effectiveInputLimit
      : thresholds.threshold;

  if (!force && messageTokens <= effectiveThreshold) {
    return {
      messages,
      messageTokens
    };
  }
  if (isStopRequested({ stopSignal: signal, checkIsStopping })) {
    return {
      messages,
      messageTokens
    };
  }

  const checkpointTargetTokenLimit = getRequestCheckpointOutputTargetTokens(
    model.config.maxContext
  );
  const checkpointCompletionTokenLimit = getCompressionTokenLimit(
    model.config.maxContext,
    REQUEST_CHECKPOINT_COMPLETION_ACCEPT_CONTEXT_RATIO
  );
  const checkpointWarnTokenLimit = getCompressionTokenLimit(
    model.config.maxContext,
    CHECKPOINT_OUTPUT_TARGET_RATIO
  );

  logger.info('Message compression started');

  const buildEmergencyRecovery = async (params: {
    checkpointContext?: string;
    usage?: ChatNodeUsageType;
    requestIds?: string[];
  }) => {
    const existingCheckpoint = otherMessages.find(
      (msg) =>
        msg.role === ChatCompletionRequestMessageRoleEnum.User &&
        msg.hideInUI &&
        typeof msg.content === 'string' &&
        msg.content.includes(CONTEXT_CHECKPOINT_START_TAG)
    );
    const latestUserMessage = [...otherMessages]
      .reverse()
      .find((msg) => msg.role === ChatCompletionRequestMessageRoleEnum.User && !msg.hideInUI);
    const latestUserText = (() => {
      if (typeof latestUserMessage?.content === 'string') return latestUserMessage.content;
      if (Array.isArray(latestUserMessage?.content)) {
        const text = latestUserMessage.content
          .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
          .map((part) => part.text)
          .join('\n')
          .trim();
        return text || undefined;
      }
      return undefined;
    })();
    const emergencyCheckpoint = buildEmergencyFallbackCheckpoint({
      activePlan,
      activeSpillRefs,
      existingCheckpoint:
        typeof existingCheckpoint?.content === 'string' ? existingCheckpoint.content : undefined,
      checkpointContext: params.checkpointContext,
      latestUserText
    });
    const emergencyMessage = createContextCheckpointMessage(emergencyCheckpoint);
    // 紧急兜底路径剥离全部大体积图片/音视频 part 并直接复用脱敏后的 sanitizedTail，
    // 避免把未清理媒体的原消息发给上游导致 L4 唯一一次自愈重试再次超限失败。
    const stripMediaForEmergencyRecovery = (
      message: ChatCompletionMessageParam
    ): ChatCompletionMessageParam => {
      if (!('content' in message) || !Array.isArray(message.content)) {
        return message;
      }
      const nextParts = message.content.map((part) => {
        if (part.type === 'text') return part;
        const mediaLabel =
          part.type === 'image_url'
            ? 'image'
            : part.type === 'input_audio'
              ? 'audio'
              : part.type === 'video_url'
                ? 'video'
                : 'media';
        return {
          type: 'text' as const,
          text: `[${mediaLabel} omitted during emergency overflow recovery]`
        };
      });
      return {
        ...message,
        content: nextParts
      } as ChatCompletionMessageParam;
    };
    const candidateTail = latestUserMessage
      ? [stripMediaForEmergencyRecovery(latestUserMessage)]
      : [];
    const sanitizedTail = sanitizeCheckpointTailForPersistence({ messages: candidateTail });
    const finalMessages = [...systemMessages, emergencyMessage, ...sanitizedTail];
    const compressedTokens = await countRequestMessagesTokens({
      messages: finalMessages,
      tools
    });

    return {
      messages: finalMessages,
      messageTokens: compressedTokens,
      ...(params.usage ? { usage: params.usage } : {}),
      ...(params.requestIds ? { requestIds: params.requestIds } : {}),
      contextCheckpoint: emergencyCheckpoint,
      ...(sanitizedTail.length > 0 ? { contextCheckpointTail: sanitizedTail } : {})
    };
  };

  try {
    // 业务恢复快照只在真正压缩时生成；读取失败保留原上下文，不能发布缺少入口的 checkpoint。
    const checkpointContext = await getCheckpointContext?.();

    const { prefixToCompact, retainedTail, sanitizedTail } =
      retainTail && !aggressive
        ? await splitPrefixAndRetainedTail({
            otherMessages,
            retainTailTokens: contextBudget.l3RetainTailTokens
          })
        : {
            prefixToCompact: otherMessages,
            retainedTail: [] as ChatCompletionMessageParam[],
            sanitizedTail: [] as ChatCompletionMessageParam[]
          };

    const compressPrompt = await getCompressRequestMessagesPrompt();
    const userPrompt =
      retainTail || force
        ? await buildBoundedCheckpointUserPrompt({
            messages: prefixToCompact,
            outputTokenLimit: checkpointTargetTokenLimit,
            maxInputTokens: contextBudget.l3SummaryInputHardCap,
            systemPrompt: compressPrompt
          })
        : await getCompressRequestMessagesUserPrompt({
            messages: prefixToCompact,
            outputTokenLimit: checkpointTargetTokenLimit
          });

    const { answerText, usage, requestId, finish_reason } = await createLLMResponse({
      throwError: false,
      isAborted: checkIsStopping,
      signal,
      userKey,
      teamId,
      body: {
        stream: true,
        model,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.System,
            content: compressPrompt
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: userPrompt
          }
        ],
        reasoning_effort: reasoningEffort
      }
    });

    // 只有携带有效 key 的外部账号才视为调用方自带渠道，不在 FastGPT 侧重复计费。
    const totalPoints = usage.usedUserOpenAIKey
      ? 0
      : formatModelChars2Points({
          model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens
        }).totalPoints;
    const compressedUsage = {
      ...(usage.calls ? { calls: modelCallCharges(usage, totalPoints) } : {}),
      itemType: UsageItemTypeEnum.contextCompress,
      moduleName: i18nT('account_usage:compress_llm_messages'),
      modelId: model.modelId,
      totalPoints,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens
    };

    if (!answerText) {
      logger.warn('Message compression failed', {
        reason: 'empty_response',
        originalTokens: messageTokens,
        threshold: effectiveThreshold,
        requestId,
        finishReason: finish_reason
      });
      if (force) {
        return buildEmergencyRecovery({
          checkpointContext,
          usage: compressedUsage,
          requestIds: [requestId]
        });
      }
      return { messages, messageTokens, usage: compressedUsage, requestIds: [requestId] };
    }

    if (finish_reason === 'close') {
      logger.info('Message compression skipped', {
        reason: 'request_closed',
        originalTokens: messageTokens,
        threshold: effectiveThreshold,
        requestId
      });
      return { messages, messageTokens, usage: compressedUsage, requestIds: [requestId] };
    }

    const checkpointContent = normalizeContextCheckpointContent(answerText);

    if (!checkpointContent) {
      logger.warn('Message compression failed', {
        reason: 'invalid_checkpoint_content',
        originalTokens: messageTokens,
        threshold: effectiveThreshold,
        requestId,
        answerTextLength: answerText.length
      });
      if (force) {
        return buildEmergencyRecovery({
          checkpointContext,
          usage: compressedUsage,
          requestIds: [requestId]
        });
      }
      return { messages, messageTokens, usage: compressedUsage, requestIds: [requestId] };
    }

    const compressedContextContent = [
      createCompressedContextContent({ activePlan, activeSpillRefs, checkpointContent }),
      checkpointContext
    ]
      .filter(Boolean)
      .join('\n\n');
    const checkpointMessage = createContextCheckpointMessage(compressedContextContent);
    const finalMessages = [...systemMessages, checkpointMessage, ...retainedTail];
    const compressedTokens = await countRequestMessagesTokens({
      messages: finalMessages,
      tools
    });

    if (usage.outputTokens >= checkpointCompletionTokenLimit) {
      logger.warn('Message compression completion exceeds soft limit, keeping LLM checkpoint', {
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        completionTokenLimit: checkpointCompletionTokenLimit,
        originalTokens: messageTokens,
        compressedTokens
      });
    }

    if (compressedTokens > checkpointWarnTokenLimit) {
      logger.warn('Message compression result still exceeds target', {
        reason: 'compressed_messages_over_threshold',
        originalTokens: messageTokens,
        compressedTokens,
        compressedTokenLimit: checkpointWarnTokenLimit,
        maxContext: model.config.maxContext,
        requestId,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens
      });
    }

    logger.info('Message compression succeeded', {
      originalTokens: messageTokens,
      compressedTokens,
      retainedTailCount: retainedTail.length
    });

    return {
      messages: finalMessages,
      messageTokens: compressedTokens,
      usage: compressedUsage,
      requestIds: [requestId],
      contextCheckpoint: compressedContextContent,
      ...(sanitizedTail.length > 0 ? { contextCheckpointTail: sanitizedTail } : {})
    };
  } catch (error) {
    logger.error('Message compression failed', {
      reason: 'exception',
      originalTokens: messageTokens,
      threshold: effectiveThreshold,
      error
    });
    if (force) {
      return buildEmergencyRecovery({});
    }
    return { messages, messageTokens };
  }
};

/**
 * 将超长文本切成 LLM 可处理的字符块。
 *
 * 这里不做精确 token 切分，原因是 chunk 只负责控制单次请求规模；合并结果会再次用真实 token 校验。
 */
function splitIntoChunks(content: string, chunkSize: number): string[] {
  const chunks: string[] = [];
  const totalLength = content.length;
  // 这里不追求精确切 token，只需要把超长文本切到单次 LLM 请求可接受的字符规模。
  const chunkCharSize = chunkSize * APPROX_CHARS_PER_TOKEN;

  for (let i = 0; i < totalLength; i += chunkCharSize) {
    chunks.push(content.substring(i, i + chunkCharSize));
  }

  return chunks;
}

/**
 * 通用的大内容压缩函数
 * 先使用规则清理压缩；如果清理后仍超过 compressedTokenLimit，再进行 LLM 分块压缩。
 * compressedTokenLimit 表示“压缩结果允许占用的 token 上限”，不是 LLM 请求的 max_tokens。
 */
export const compressLargeContent = async ({
  content,
  model,
  compressedTokenLimit,
  itemType = UsageItemTypeEnum.contextCompress,
  moduleName = i18nT('account_usage:llm_compress_text'),
  reasoningEffort,
  userKey,
  teamId,
  checkIsStopping,
  signal
}: {
  content: string;
  model: LLMModelDataType;
  compressedTokenLimit: number;
  itemType?: UsageItemTypeEnum.contextCompress | UsageItemTypeEnum.toolResponseCompress;
  moduleName?: string;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  userKey?: OpenaiAccountType;
  teamId: string;
  checkIsStopping?: CreateLLMResponseProps['isAborted'];
  signal?: AbortSignal;
}): Promise<{
  compressed: string;
  usage?: ChatNodeUsageType;
  requestIds?: string[];
}> => {
  const isStopped = () => isStopRequested({ stopSignal: signal, checkIsStopping });
  type CompressUsageType = {
    calls: ReturnType<typeof modelCallCharges>;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    totalPoints: number;
    requestIds: string[];
  };
  const effectiveCompressedTokenLimit = compressedTokenLimit;

  const chunkAndCompress = async (params: {
    content: string;
    compressedTokenLimit: number;
    model: LLMModelDataType;
  }): Promise<{
    compressed: string;
    usage: CompressUsageType;
  }> => {
    async function compressSingleChunk(params: {
      chunk: string;
      model: LLMModelDataType;
      chunkTokenLimit: number;
      chunkIndex?: number;
    }): Promise<{
      compressed: string;
      usage: CompressUsageType;
    }> {
      const { chunk, model, chunkTokenLimit, chunkIndex } = params;
      if (isStopped()) {
        return {
          compressed: chunk,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalPoints: 0,
            calls: [],
            requestIds: []
          }
        };
      }

      const compressPrompt = await getCompressLargeContentPrompt();
      const userPrompt = await getCompressLargeContentUserPrompt({
        content: chunk,
        outputTokenLimit: chunkTokenLimit
      });

      logger.debug(
        `[Chunk compression] ${chunkIndex !== undefined ? `Chunk ${chunkIndex + 1}` : 'Single chunk'}`,
        {
          chunkLength: chunk.length,
          chunkTokenLimit
        }
      );

      const { answerText, usage, requestId, finish_reason } = await createLLMResponse({
        throwError: false,
        isAborted: checkIsStopping,
        signal,
        userKey,
        teamId,
        saveLLMResponseRecord: false,
        body: {
          model,
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.System,
              content: compressPrompt
            },
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: userPrompt
            }
          ],
          stream: false,
          reasoning_effort: reasoningEffort
        }
      });

      const totalPoints = usage.usedUserOpenAIKey
        ? 0
        : formatModelChars2Points({
            model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens
          }).totalPoints;
      const chunkUsage = {
        ...usage,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheCreationTokens: usage.cacheCreationTokens ?? 0,
        totalPoints,
        calls: modelCallCharges(usage, totalPoints),
        requestIds: [requestId]
      };

      if (finish_reason === 'close' || isStopped()) {
        return {
          compressed: chunk,
          usage: chunkUsage
        };
      }

      if (!answerText) {
        logger.warn('Chunk compression failed', {
          reason: 'empty_response',
          chunkIndex,
          chunkLength: chunk.length,
          chunkTokenLimit,
          requestId
        });
        return {
          compressed: chunk,
          usage: chunkUsage
        };
      }

      return {
        compressed: answerText.trim(),
        usage: chunkUsage
      };
    }

    const { content, compressedTokenLimit, model } = params;

    const thresholds = calculateCompressionThresholds(model.config.maxContext);
    const chunkPerThresholds = Math.min(
      thresholds.chunkSize,
      Math.max(1, Math.floor((model.config.maxContext - compressedTokenLimit) / 2))
    );

    const chunks = splitIntoChunks(content, chunkPerThresholds);
    const chunkCount = chunks.length;
    const chunkTokenLimit = Math.max(
      1,
      Math.floor((compressedTokenLimit * 0.65) / Math.max(1, chunkCount))
    );

    logger.debug('LLM chunk compression Starting', {
      chunkCount,
      chunkPerThresholds,
      chunkTokenLimit,
      originTotalLength: content.length
    });

    const usage: CompressUsageType = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalPoints: 0,
      calls: [],
      requestIds: []
    };

    const compressedChunks = await batchRun({
      arr: chunks,
      fn: async (chunk, index) => {
        if (isStopped()) return chunk;
        const result = await compressSingleChunk({
          chunk,
          model,
          chunkTokenLimit,
          chunkIndex: index
        });
        usage.inputTokens += result.usage.inputTokens;
        usage.outputTokens += result.usage.outputTokens;
        usage.cacheReadTokens += result.usage.cacheReadTokens;
        usage.cacheCreationTokens += result.usage.cacheCreationTokens;
        usage.totalPoints += result.usage.totalPoints;
        usage.calls.push(...result.usage.calls);
        usage.requestIds.push(...result.usage.requestIds);

        return result.compressed;
      }
    });

    if (isStopped()) {
      return {
        compressed: content,
        usage
      };
    }

    let merged = compressedChunks.join('\n\n');

    // LLM 输出长度不可控，合并后仍需做一次真实 token 校验。
    let finalTokens = await countPromptTokens(merged, { source: 'agent_compression' });

    const sourceTokens = await countPromptTokens(content, { source: 'agent_compression' });

    logger.info('LLM chunk compression Completed', {
      originalTokens: sourceTokens,
      finalTokens,
      compressedTokenLimit,
      success: finalTokens <= compressedTokenLimit
    });

    if (finalTokens > compressedTokenLimit) {
      logger.warn('LLM chunk compression exceeded limit, running merge compression', {
        reason: 'chunk_merge_over_budget',
        finalTokens,
        compressedTokenLimit,
        exceedRatio: (finalTokens / compressedTokenLimit).toFixed(2)
      });

      let needsDeterministicTruncate = false;
      for (let round = 0; round < MERGED_COMPRESSION_MAX_ROUNDS; round++) {
        if (isStopped()) {
          return {
            compressed: content,
            usage
          };
        }
        const previousMergedLength = merged.length;
        const result = await compressSingleChunk({
          chunk: merged,
          model,
          // 留出少量余量，避免模型输出刚好贴线后被 message 包装 token 挤爆。
          chunkTokenLimit: Math.max(1, Math.floor(compressedTokenLimit * 0.9)),
          chunkIndex: undefined
        });
        usage.inputTokens += result.usage.inputTokens;
        usage.outputTokens += result.usage.outputTokens;
        usage.cacheReadTokens += result.usage.cacheReadTokens;
        usage.cacheCreationTokens += result.usage.cacheCreationTokens;
        usage.totalPoints += result.usage.totalPoints;
        usage.calls.push(...result.usage.calls);
        usage.requestIds.push(...result.usage.requestIds);

        if (isStopped()) {
          return {
            compressed: content,
            usage
          };
        }

        merged = result.compressed;
        finalTokens = await countPromptTokens(merged, { source: 'agent_compression' });

        if (finalTokens <= compressedTokenLimit) break;

        // 模型如果只是复读或轻微改写，继续二次压缩收益很低，直接走确定性兜底。
        if (merged.length >= previousMergedLength * 0.95) {
          needsDeterministicTruncate = true;
          break;
        }
      }

      if (needsDeterministicTruncate || finalTokens > compressedTokenLimit) {
        logger.warn('LLM merge compression still exceeded limit, applying head-tail truncate', {
          reason: needsDeterministicTruncate
            ? 'merge_compression_low_gain'
            : 'merge_compression_over_budget',
          finalTokens,
          compressedTokenLimit,
          exceedRatio: (finalTokens / compressedTokenLimit).toFixed(2)
        });

        merged = truncateContentByHeadTail({
          content: merged,
          compressedTokenLimit,
          currentTokens: finalTokens
        });
        merged = await shrinkContentToTokenBudget({
          content: merged,
          tokenLimit: compressedTokenLimit
        });
      }
    }
    // 如果 LLM 输出明显过短，追加原文 head-tail 摘录，保留关键信息， 防止 LLM 把中文长文压成“泛泛摘要”，导致事实和标签都丢
    merged = await appendSourceExcerptForUnderfilledCompression({
      compressed: merged,
      source: content,
      sourceTokens,
      tokenLimit: compressedTokenLimit
    });
    merged = await appendSourceAnchorsWithinBudget({
      compressed: merged,
      source: content,
      tokenLimit: compressedTokenLimit
    });

    return {
      compressed: merged,
      usage
    };
  };

  // 使用准确的 token 统计；已在结果预算内时，不需要压缩。
  let currentTokens = await countPromptTokens(content, { source: 'agent_compression' });

  if (currentTokens <= effectiveCompressedTokenLimit || isStopped()) {
    return {
      compressed: content
    };
  }

  // 先做无损或低损的规则清理，避免为 URL、Base64、长 ID 这类低语义内容消耗 LLM 压缩成本。
  // 1. 移除 HTTP/HTTPS URLs
  content = content.replace(/https?:\/\/[^\s"'(),}\]]+/gi, '');

  // 2. 移除 Base64 编码内容（通常是很长的字母数字字符串）
  content = content.replace(/\b[a-zA-Z0-9+\/]{100,}={0,2}\b/g, '[BASE64_DATA]');

  currentTokens = await countPromptTokens(content, { source: 'agent_compression' });
  if (currentTokens <= effectiveCompressedTokenLimit || isStopped()) {
    return {
      compressed: content.trim()
    };
  }

  // 3. 移除 Markdown 图片标记
  content = content.replace(/!\[([^\]]*)\]\([^)]+\)/g, '[$1]');

  // 4. 移除文件路径（保留文件名）
  content = content.replace(/[\/\w\-_]+\/[\w\-_]+\.\w+/g, (match) => {
    const parts = match.split('/');
    return parts[parts.length - 1];
  });

  // 5. 移除 UUID 和长 ID
  content = content.replace(/\b[a-f0-9]{32,}\b/gi, '');
  content = content.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    ''
  );

  // 6. 移除时间戳
  content = content.replace(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g,
    ''
  );

  // 7. 压缩空白字符
  content = content.replace(/[ \t]+/g, ' ');
  content = content.replace(/\n{3,}/g, '\n\n');

  currentTokens = await countPromptTokens(content, { source: 'agent_compression' });
  if (currentTokens <= effectiveCompressedTokenLimit || isStopped()) {
    return {
      compressed: content.trim()
    };
  }

  logger.debug('Compress large content Starting', {
    currentTokens,
    compressedTokenLimit: effectiveCompressedTokenLimit,
    contentLength: content.length
  });

  // 8. 规则清理仍超限时，再进入成本更高的分块 LLM 压缩。
  try {
    const result = await chunkAndCompress({
      content,
      compressedTokenLimit: effectiveCompressedTokenLimit,
      model
    });
    const hasUsage =
      result.usage.inputTokens > 0 ||
      result.usage.outputTokens > 0 ||
      result.usage.requestIds.length > 0;
    // 格式化为 ChatNodeUsageType
    return {
      compressed: result.compressed.trim(),
      ...(hasUsage
        ? {
            usage: {
              ...(result.usage.calls.length > 0 ? { calls: result.usage.calls } : {}),
              itemType,
              moduleName,
              modelId: model.modelId,
              totalPoints: result.usage.totalPoints,
              inputTokens: result.usage.inputTokens,
              outputTokens: result.usage.outputTokens,
              cacheReadTokens: result.usage.cacheReadTokens,
              cacheCreationTokens: result.usage.cacheCreationTokens
            },
            requestIds: result.usage.requestIds
          }
        : {})
    };
  } catch (error) {
    logger.error('Chunk compression failed, returning cleaned content without LLM compression', {
      reason: 'exception',
      error,
      compressedTokenLimit: effectiveCompressedTokenLimit,
      cleanedContentTokens: currentTokens
    });
    return {
      compressed: content.trim()
    };
  }
};

export const compressToolResponse = async ({
  response,
  model,
  reasoningEffort,
  userKey,
  teamId,
  checkIsStopping,
  signal,
  spillEnabled = false
}: {
  response: string;
  model: LLMModelDataType;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  userKey?: OpenaiAccountType;
  teamId: string;
  checkIsStopping?: CreateLLMResponseProps['isAborted'];
  signal?: AbortSignal;
  /** 启用外置快照后采用双封顶与确定性预览，跳过破坏性正则清洗与高成本分块 LLM 压缩。 */
  spillEnabled?: boolean;
}): Promise<{
  compressed: string;
  compressionKind: ToolResponseCompressionKind;
  isLossy: boolean;
  sourceFormat: 'json' | 'text';
  usage?: ChatNodeUsageType;
  requestIds?: string[];
}> => {
  const isStopped = () => isStopRequested({ stopSignal: signal, checkIsStopping });
  if (!response || isStopped()) {
    return {
      compressed: response,
      compressionKind: 'none',
      isLossy: false,
      sourceFormat: 'text'
    };
  }

  const responseTokens = await countPromptTokens(response, { source: 'agent_compression' });
  const { directReturnTokenLimit, lightProcessTokenLimit, llmCompressedTokenLimit } =
    getToolResponseCompressionLimits({
      maxContext: model.config.maxContext
    });
  const effectiveDirectLimit = spillEnabled
    ? calculateContextBudget({
        maxContext: model.config.maxContext,
        maxResponse: model.config.maxResponse
      }).toolSpillDirectReturnLimit
    : directReturnTokenLimit;

  // 预算内工具结果直接发给模型，保持原始结构和可读性。
  if (responseTokens <= effectiveDirectLimit || isStopped()) {
    return {
      compressed: response,
      compressionKind: 'none',
      isLossy: false,
      sourceFormat: 'text'
    };
  }

  if (spillEnabled) {
    // 启用外置快照后：JSON 走无损 minify 或保归属结构预览；纯文本走非破坏性头尾预览（保留 URL/UUID/时间戳，0 LLM 成本）。
    try {
      const parsed = JSON.parse(response);
      if (parsed !== null && typeof parsed === 'object') {
        const minified = JSON.stringify(parsed);
        const minifiedTokens = await countPromptTokens(minified, { source: 'agent_compression' });
        if (minifiedTokens <= effectiveDirectLimit) {
          return {
            compressed: minified,
            compressionKind: 'json_minify',
            isLossy: false,
            sourceFormat: 'json'
          };
        }

        const structuralSummary = summarizeJsonStructure({
          compressedTokenLimit: effectiveDirectLimit,
          value: parsed,
          includeRecordSamples: true
        });
        return {
          compressed: structuralSummary,
          compressionKind: 'json_summary',
          isLossy: true,
          sourceFormat: 'json'
        };
      }
    } catch {
      // Non-JSON responses fall through to non-destructive head-tail preview.
    }

    const preview = buildHeadTailTextPreview({
      content: response,
      targetTokenLimit: effectiveDirectLimit
    });
    return {
      compressed: preview,
      compressionKind: 'text_preview',
      isLossy: preview !== response,
      sourceFormat: 'text'
    };
  }

  const lightProcessed = await lightProcessToolResponse({
    response,
    targetTokenLimit: directReturnTokenLimit
  });
  const lightProcessedTokens = await countPromptTokens(lightProcessed.processed, {
    source: 'agent_compression'
  });

  // 大于 20% context 的工具结果先做本地精简；精简后不超过 50% context 则不进入 LLM 压缩。
  if (lightProcessedTokens <= lightProcessTokenLimit || isStopped()) {
    return {
      compressed: lightProcessed.processed,
      compressionKind: lightProcessed.compressionKind,
      isLossy: lightProcessed.isLossy,
      sourceFormat: lightProcessed.sourceFormat
    };
  }

  // 调用通用压缩函数
  const result = await compressLargeContent({
    content: lightProcessed.processed,
    model,
    compressedTokenLimit: llmCompressedTokenLimit,
    itemType: UsageItemTypeEnum.toolResponseCompress,
    moduleName: i18nT('account_usage:tool_response_compress'),
    reasoningEffort,
    userKey,
    teamId,
    checkIsStopping,
    signal
  });

  if (isStopped()) {
    return {
      ...result,
      compressionKind: 'llm_compress',
      isLossy: result.compressed !== response,
      sourceFormat: lightProcessed.sourceFormat
    };
  }

  const compressedTokens = await countPromptTokens(result.compressed, {
    source: 'agent_compression'
  });
  if (compressedTokens > llmCompressedTokenLimit) {
    logger.warn('Tool response compression result still exceeds target', {
      reason: 'compressed_tool_response_over_target',
      originalTokens: responseTokens,
      lightProcessedTokens,
      compressedTokens,
      compressedTokenLimit: llmCompressedTokenLimit,
      maxContext: model.config.maxContext,
      requestIds: result.requestIds
    });
  }

  return {
    ...result,
    compressionKind: 'llm_compress',
    isLossy: true,
    sourceFormat: lightProcessed.sourceFormat
  };
};
