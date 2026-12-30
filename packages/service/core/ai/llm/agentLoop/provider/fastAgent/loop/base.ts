import { createHash } from 'node:crypto';
import { isUnrecoverableWorkflowPersistenceError } from '../../../../../../chat/nodeResponseStorage';
import { workflowScheduleMessages } from '../../../../../../workflow/dispatch/schedule/messages';
import type { AgentLoopPause, AgentLoopPausedTool } from '../../../domain/result';
import type { AgentAskInteractive, AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageContentPart,
  CompletionFinishReason
} from '@fastgpt/global/core/ai/llm/type';
import {
  ChatCompletionRequestMessageRoleEnum,
  LLM_TOOL_CALL_ARGUMENTS_INVALID_RESPONSE,
  LLM_TOOL_CALL_ARGUMENTS_TRUNCATED_RESPONSE
} from '@fastgpt/global/core/ai/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { CreateLLMResponseProps } from '../../../../request';
import { createLLMResponse } from '../../../../request';
import type { BlockedToolCallReason, LLMAttachedMediaMap } from '../../../../request/types';
import { compressRequestMessages, compressToolResponse } from '../../../../compress';
import {
  calculateContextBudget,
  createTokenCalibrationTracker,
  estimateMediaHeuristicTokens,
  hasMultimodalMediaParts
} from '../../../../compress/budget';
import { isContextOverflowError } from '../../../../compress/overflow';
import { pruneHistoryMessages, stripCompletedTurnReasoning } from '../../../../compress/prune';
import { attachSpillReference } from '../../../domain/systemTool/toolOutput/query';
import type {
  AgentToolOutputSpillMetadata,
  AgentToolOutputSpillStore
} from '../../../domain/systemTool/toolOutput/store';
import { repeatedBatchError, repeatedBatchLimit, repeatedBatchReminder } from './constants';
import { filterEmptyAssistantMessages } from './message';
import { countGptMessagesTokens } from '../../../../../../../common/string/tiktoken';
import { getLogger, LogCategories } from '../../../../../../../common/logger';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { formatModelChars2Points } from '../../../../../../../support/wallet/usage/utils';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { AgentLoopAssistantResponse } from '../../../domain/tool';
import { buildToolMessageContent } from '../../../domain/tool';
import type {
  AgentLoopChildrenInteractiveParams,
  AgentLoopCompletionPolicy,
  AgentLoopInteractiveToolExecuteParams,
  AgentLoopToolExecutionResult,
  AgentLoopUsage
} from './type';
import type { AgentLoopLeafConcurrencyRunner } from '../../../domain/runtime';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { normalizeToolResponseContent } from '@fastgpt/global/core/ai/llm/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  isModerationBlockErrorMessage,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  createFileClassificationContext,
  type FileClassificationContext
} from '../../../../../../../common/file/classification';
import {
  isStopRequested,
  raceWithLeafStopGrace,
  STOPPED_TOOL_RESPONSE_TEXT,
  type RaceWithLeafStopGraceResult,
  type StopChildSchedulerTracker
} from '../../../../../../../common/system/abort';

type RunAgentCallProps<TChildrenResponse = unknown> = {
  maxRunAgentTimes: number;
  consumeStep?: () => boolean;
  lang?: localeType;
  completionPolicy?: AgentLoopCompletionPolicy;
  getCheckpointContext?: () => Promise<string>;
  batchToolSize?: number;
  fileContext?: FileClassificationContext;
  body: CreateLLMResponseProps['body'] & {
    tools: ChatCompletionTool[];
    temperature?: number;
    top_p?: number;
    stream?: boolean;
  };

  isAborted: CreateLLMResponseProps['isAborted'];
  stopSignal?: AbortSignal;
  leafStopGraceMs?: number;
  enterChildScheduler?: () => () => void;
  runInToolSchedulerScope?: <T>(
    fn: (childTracker: StopChildSchedulerTracker) => Promise<T>
  ) => Promise<T>;
  runWithLeafConcurrency?: AgentLoopLeafConcurrencyRunner;
  userKey?: CreateLLMResponseProps['userKey'];
  teamId: string;

  childrenInteractiveParams?: AgentLoopChildrenInteractiveParams;
  /** 每轮压缩时读取最新 plan，避免传入 loop 启动时的过期快照。 */
  getActivePlan?: () => AgentPlanType | undefined;
  toolOutputSpillStore?: AgentToolOutputSpillStore;
  getToolVisibility?: (
    call: ChatCompletionMessageToolCall
  ) => { internalOnly?: boolean; hideInUI?: boolean } | undefined;
  onPrimeSpillCache?: (params: { content: string; metadata: AgentToolOutputSpillMetadata }) => void;
  // LLM 压缩后回调
  onAfterCompressContext?: (e: {
    usage?: AgentLoopUsage;
    requestIds: string[];
    seconds: number;
    contextCheckpoint?: string;
    contextCheckpointTail?: ChatCompletionMessageParam[];
  }) => void;
  // L2 零成本剪枝后回调（独立事件，不产生伪 LLM 压缩节点卡片）
  onAfterContextPrune?: (e: {
    prunedToolCount: number;
    offloadedMediaCount: number;
    beforeTokens: number;
    afterTokens: number;
    prunedToolCalls?: Record<string, string>;
  }) => void;
  // 处理交互工具
  onRunInteractiveTool: (
    e: AgentLoopInteractiveToolExecuteParams
  ) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  // 处理工具响应
  onRunTool: (e: {
    call: ChatCompletionMessageToolCall;
    messages: ChatCompletionMessageParam[];
    assistantMessage?: ChatCompletionMessageParam;
    attachedMediaUrls?: LLMAttachedMediaMap;
  }) => Promise<AgentLoopToolExecutionResult<TChildrenResponse | AgentAskInteractive>>;
  // 返回 false 的工具会按 toolCalls 顺序串行执行，用于 plan/ask_user 这类有状态内部工具。
  canBatchTool?: (call: ChatCompletionMessageToolCall) => boolean;
  // 每次 createLLMResponse 的生命周期回调。
  // workflow adapter 用它向客户端展示模型运行状态，并增量收集 requestId。
  onLLMRequestStart?: (e: { requestIndex: number; modelName: string; responseId: string }) => void;
  onLLMRequestEnd?: (e: {
    responseId: string;
    assistantMessage?: ChatCompletionMessageParam;
    requestIndex: number;
    modelName: string;
    requestId: string;
    finishReason?: CompletionFinishReason;
    answerText?: string;
    reasoningText?: string;
    toolCalls?: ChatCompletionMessageToolCall[];
    calls?: AgentLoopUsage['calls'];
    usage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      totalPoints: number;
    };
    firstTokenTime?: number;
    seconds: number;
    error?: unknown;
  }) => void;
  onToolRunEnd?: (e: {
    resumed?: boolean;
    modelResponseId?: string;
    hideInUI?: boolean;
    internalOnly?: boolean;
    call: ChatCompletionMessageToolCall;
    response: string;
    content?: string | ChatCompletionToolMessageContentPart[];
    assistantMessages?: ChatCompletionMessageParam[];
    assistantResponses?: AgentLoopAssistantResponse[];
    errorMessage?: string;
    seconds: number;
    usages?: AgentLoopUsage[];
    metadata?: unknown;
    subAgentRef?: unknown;
    interactive?: TChildrenResponse | AgentAskInteractive;
    toolResponseCompress?: {
      response: string;
      modelName: string;
      usage: AgentLoopUsage;
      requestIds: string[];
      seconds: number;
    };
  }) => void;
  onUserMessage?: (e: { content: string; source: 'server' }) => void;
  onToolCall?: (e: { call: ChatCompletionMessageToolCall }) => void;
  onToolParam?: (e: { call: ChatCompletionMessageToolCall; argsDelta: string }) => void;
  onToolRunStart?: (e: { call: ChatCompletionMessageToolCall }) => void;
  onStreaming?: (e: { text: string }) => void;
  onReasoning?: (e: { text: string }) => void;
};

type RunAgentResponse<TChildrenResponse = unknown> = {
  requestIds: string[];
  error?: any;
  completeMessages: ChatCompletionMessageParam[]; // Loop request complete messages
  assistantMessages: ChatCompletionMessageParam[]; // Loop assistant response messages
  pause?: AgentLoopPause<TChildrenResponse>;

  // Usage
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  llmTotalPoints: number; // 每次 LLM 调用单独计价后的累计价格（用于梯度计费）
  contextCheckpoint?: string;
  contextCheckpointTail?: ChatCompletionMessageParam[];

  finish_reason: CompletionFinishReason | undefined;
};

const logger = getLogger(LogCategories.MODULE.AI.LLM);

/** 粗估消息文本字符总长，用于首轮 L2 预检（避免小请求多一次 tiktoken 统计）。 */
const estimateRoughMessageChars = (messages: ChatCompletionMessageParam[]): number => {
  let total = 0;
  for (const message of messages) {
    if (typeof message.content === 'string') {
      total += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === 'text') {
          total += part.text.length;
        }
      }
    }
    if (message.role === ChatCompletionRequestMessageRoleEnum.Assistant && message.tool_calls) {
      for (const call of message.tool_calls) {
        total += (call.function?.name?.length ?? 0) + (call.function?.arguments?.length ?? 0);
      }
    }
  }
  return total;
};

/** 按原顺序比较工具名和参数内容。被拦截的参数可能已替换为 {}，不能与修正后的合法空参混淆。 */
const buildToolCallSignature = (
  toolCalls: ChatCompletionMessageToolCall[],
  blockedToolCalls: Record<string, BlockedToolCallReason>
): string =>
  toolCalls
    .map((toolCall) => {
      const argHash = createHash('sha256')
        .update(toolCall.function.arguments ?? '')
        .digest('hex')
        .slice(0, 16);
      return `${toolCall.function.name}:${argHash}:${blockedToolCalls[toolCall.id] ?? ''}`;
    })
    .join(',');

/**
 * 上下文压缩，内部会判断是否需要压缩
 */
export const onCompressContext = async ({
  activePlan,
  activeSpillRefs,
  getCheckpointContext,
  isAborted,
  stopSignal,
  messageTokens,
  requestMessages,
  modelData,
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
  isAborted: RunAgentCallProps['isAborted'];
  stopSignal?: AbortSignal;
  messageTokens?: number;
  requestMessages: ChatCompletionMessageParam[];
  modelData: LLMModelDataType;
  maxTokens?: number;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  tools?: ChatCompletionTool[];
  userKey: RunAgentCallProps['userKey'];
  teamId: RunAgentCallProps['teamId'];
  retainTail?: boolean;
  force?: boolean;
  aggressive?: boolean;
}) => {
  const compressStartTime = Date.now();
  const result = await compressRequestMessages({
    activePlan,
    activeSpillRefs,
    getCheckpointContext,
    checkIsStopping: isAborted,
    signal: stopSignal,
    messageTokens,
    messages: requestMessages,
    model: modelData,
    maxTokens,
    reasoningEffort,
    tools,
    userKey,
    teamId,
    retainTail,
    force,
    aggressive
  });
  if (result.usage || result.contextCheckpoint || result.messages !== requestMessages) {
    return {
      messages: result.messages,
      messageTokens: result.messageTokens,
      hasCompressedContext: true,
      usage: result.usage,
      requestIds: result.requestIds ?? [],
      seconds: +((Date.now() - compressStartTime) / 1000).toFixed(2),
      contextCheckpoint: result.contextCheckpoint,
      contextCheckpointTail: result.contextCheckpointTail
    };
  }

  return {
    messages: result.messages,
    messageTokens: result.messageTokens,
    hasCompressedContext: false,
    requestIds: result.requestIds ?? [],
    seconds: +((Date.now() - compressStartTime) / 1000).toFixed(2)
  };
};

/**
 * 一个循环调用工具的 LLM 请求封装。
 * 每次循环会进行以下操作：
 * 1. 压缩请求消息: 如果满足条件则压缩请求消息
 * 2. 请求 LLM
 * 3. 调用工具（如有）： Call、Compress response
 * 4. 检查是否循环结束
 */
export const runAgentLoop = async <TChildrenResponse = unknown>({
  maxRunAgentTimes,
  consumeStep,
  lang,
  completionPolicy,
  getCheckpointContext,
  batchToolSize = 1,
  // 同次 Agent 运行的各轮模型请求共享分类缓存，支持上层传入已有上下文（如 WorkflowFileContext）。
  fileContext = createFileClassificationContext(),
  body: { model, messages, max_tokens, ...body },

  userKey,
  teamId,
  isAborted,
  stopSignal,
  leafStopGraceMs,
  enterChildScheduler,
  runInToolSchedulerScope,
  runWithLeafConcurrency,

  onAfterCompressContext,
  onAfterContextPrune,
  toolOutputSpillStore,
  getToolVisibility,
  onPrimeSpillCache,
  getActivePlan,
  childrenInteractiveParams,
  onRunInteractiveTool,

  onToolCall,
  onToolParam,
  onToolRunStart,
  onToolRunEnd,
  onUserMessage,
  onRunTool,
  canBatchTool = () => true,
  onLLMRequestStart,
  onLLMRequestEnd,

  onReasoning,
  onStreaming
}: RunAgentCallProps<TChildrenResponse>): Promise<RunAgentResponse<TChildrenResponse>> => {
  const modelData = model;
  const isStopping = () => isStopRequested({ stopSignal, checkIsStopping: isAborted });
  const exitScheduler = enterChildScheduler?.();
  // 记录本轮动态返回 hideInUI/internalOnly 的工具实例，确保 L1 外置与后续 L2 归档均完整继承原可见性。
  const runtimeToolVisibility = new WeakMap<
    ChatCompletionMessageToolCall,
    { internalOnly?: boolean; hideInUI?: boolean }
  >();
  const resolveToolVisibility = (call: ChatCompletionMessageToolCall) => {
    const policy = getToolVisibility?.(call);
    const dynamic = runtimeToolVisibility.get(call);
    if (!policy && !dynamic) return undefined;
    return {
      ...(policy?.internalOnly || dynamic?.internalOnly ? { internalOnly: true } : {}),
      ...(policy?.hideInUI || dynamic?.hideInUI ? { hideInUI: true } : {})
    };
  };

  /** 统一给 LLM 调用、压缩与叶子工具叠加请求级并发约束与 1s 停止兜底；子工作流工具在进入子调度时提前还卡。 */
  const runWithLeafGraceAndConcurrency = async <T>({
    task,
    childTracker
  }: {
    task: () => Promise<T>;
    childTracker?: StopChildSchedulerTracker;
  }): Promise<RaceWithLeafStopGraceResult<T>> => {
    if (isStopping()) {
      return { status: 'detached' };
    }
    const runGraced = () =>
      raceWithLeafStopGrace({
        task,
        stopSignal,
        checkIsStopping: isAborted,
        childTracker,
        graceMs: leafStopGraceMs
      });
    if (!runWithLeafConcurrency) {
      return runGraced();
    }
    const concurrencyResult = await runWithLeafConcurrency({
      task: runGraced,
      childTracker
    });
    return concurrencyResult.status === 'aborted'
      ? { status: 'detached' }
      : concurrencyResult.value;
  };

  const runWithToolLeafGrace = async <T>(execute: () => Promise<T>) => {
    if (isStopping()) {
      return { status: 'detached' as const };
    }
    const executeWithTracker = (childTracker?: StopChildSchedulerTracker) =>
      runWithLeafGraceAndConcurrency({
        task: execute,
        childTracker
      });
    return runInToolSchedulerScope
      ? runInToolSchedulerScope(executeWithTracker)
      : executeWithTracker();
  };

  /**
   * 统一交互恢复工具与普通工具的叶子 1s 兜底、主动停止降噪与审核阻断归一化，
   * 避免两条工具执行链路出现边界分叉。
   */
  const executeToolWithStopGrace = async <TInteractive>(
    execute: () => Promise<AgentLoopToolExecutionResult<TInteractive>>,
    options?: { skipResponseCompressOnFallback?: boolean }
  ): Promise<{
    result: AgentLoopToolExecutionResult<TInteractive>;
    caughtErrorMessage?: string;
  }> => {
    const fallbackExtra = options?.skipResponseCompressOnFallback
      ? { skipResponseCompress: true }
      : {};
    try {
      const race = await runWithToolLeafGrace(execute);
      if (race.status === 'detached') {
        return {
          result: {
            response: STOPPED_TOOL_RESPONSE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      if (
        isStopping() &&
        race.value.errorMessage &&
        !isModerationBlockErrorMessage(race.value.errorMessage)
      ) {
        return {
          result: {
            ...race.value,
            response: STOPPED_TOOL_RESPONSE_TEXT,
            content: undefined,
            errorMessage: undefined,
            ...fallbackExtra
          }
        };
      }
      return { result: race.value };
    } catch (error) {
      if (isUnrecoverableWorkflowPersistenceError(error)) throw error;
      const errText = getErrText(error);
      if (isModerationBlockErrorMessage(errText)) {
        return {
          result: {
            response: MODERATION_BLOCKED_REPLACE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      if (isStopping()) {
        return {
          result: {
            response: STOPPED_TOOL_RESPONSE_TEXT,
            assistantMessages: [],
            usages: [],
            stop: false,
            ...fallbackExtra
          }
        };
      }
      const caughtErrorMessage = `Tool error: ${errText}`;
      return {
        result: {
          response: caughtErrorMessage,
          assistantMessages: [],
          usages: [],
          stop: false
        },
        caughtErrorMessage
      };
    }
  };

  try {
    let runTimes = 0;
    let pause: AgentLoopPause<TChildrenResponse> | undefined;

    // Init messages
    // 本轮产生的 assistantMessages，包括 tool 内产生的
    const assistantMessages: ChatCompletionMessageParam[] = [];
    // 多轮运行时候的请求 messages
    const normalizedInputMessages = messages.map((item) => {
      if (item.role === 'assistant' && item.tool_calls) {
        return {
          ...item,
          tool_calls: item.tool_calls.map((tool) => ({
            id: tool.id,
            type: tool.type,
            function: tool.function
          }))
        };
      }
      return item;
    });
    // DeepSeek 等思考模型仅在请求原生携带 tools（toolChoice=true 且 tools 非空）时强校验历史 assistant 必须回传 reasoning_content；
    // 无工具调用、prompt 模拟工具调用（toolChoice=false，出站不发 tools）或模型不支持 reasoning 时，于轮次边界清理已完成轮次的 reasoning_content。
    const shouldPreserveHistoryReasoning = Boolean(
      modelData.config.reasoning &&
      modelData.config.toolChoice &&
      body.tools &&
      body.tools.length > 0
    );
    let requestMessages = shouldPreserveHistoryReasoning
      ? normalizedInputMessages
      : stripCompletedTurnReasoning({ messages: normalizedInputMessages }).messages;
    let requestMessagesTokenCount: number | undefined;
    const contextBudget = calculateContextBudget({
      maxContext: modelData.config.maxContext,
      maxTokens: max_tokens ?? undefined,
      maxResponse: modelData.config.maxResponse
    });
    const tokenCalibration = createTokenCalibrationTracker();

    /**
     * requestMessages 在未压缩时主要是 append-only。
     * 已知基线 token 后，只统计新增 message，避免每轮压缩判断都重复统计完整历史。
     */
    const appendRequestMessages = async (...newMessages: ChatCompletionMessageParam[]) => {
      requestMessages.push(...newMessages);
      if (requestMessagesTokenCount !== undefined && newMessages.length > 0) {
        requestMessagesTokenCount += await countGptMessagesTokens({
          source: 'agent_context',
          messages: newMessages
        });
      }
    };

    /** 服务端续跑指令与普通 User 消息使用同一条上下文，并以隐藏消息持久化。 */
    const appendContinuationMessage = async (content: string) => {
      const message: ChatCompletionMessageParam = {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content,
        hideInUI: true
      };
      assistantMessages.push(message);
      await appendRequestMessages(message);
      onUserMessage?.({ content, source: 'server' });
      return message;
    };

    let inputTokens: number = 0;
    let outputTokens: number = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let llmTotalPoints: number = 0; // 每次 LLM 调用单独计价后累加，避免梯度计费错误
    let finish_reason: CompletionFinishReason | undefined;
    let requestError: any;
    // Latest checkpoint text & retained tail generated in this loop; caller persists them as hidden history.
    let contextCheckpoint: string | undefined;
    let contextCheckpointTail: ChatCompletionMessageParam[] | undefined;

    /**
     * 统一 L1 工具输出压缩与外置快照落盘（覆盖普通工具与交互恢复工具两条路径）。
     */
    const compressAndSpillToolResponse = async ({
      tool,
      response,
      skipResponseCompress,
      hideInUI,
      internalOnly
    }: {
      tool: ChatCompletionMessageToolCall;
      response: string;
      skipResponseCompress?: boolean;
      hideInUI?: boolean;
      internalOnly?: boolean;
    }): Promise<{
      toolFinalResponse: string;
      isCompressed: boolean;
      compressActiveMs: number;
      toolResponseCompress?: {
        response: string;
        modelName: string;
        usage: AgentLoopUsage;
        requestIds: string[];
        seconds: number;
      };
    }> => {
      const normalizedRaw = normalizeToolResponseContent(response);
      if (skipResponseCompress || isStopping()) {
        return {
          toolFinalResponse: normalizedRaw,
          isCompressed: false,
          compressActiveMs: 0
        };
      }

      let compressActiveMs = 0;
      const compressionRace = await runWithLeafGraceAndConcurrency({
        task: async () => {
          const compressStartTime = Date.now();
          try {
            return await compressToolResponse({
              response: normalizedRaw,
              model: modelData,
              reasoningEffort: body.reasoning_effort,
              userKey,
              teamId,
              checkIsStopping: isAborted,
              signal: stopSignal,
              ...(toolOutputSpillStore ? { spillEnabled: true } : {})
            });
          } finally {
            compressActiveMs = Date.now() - compressStartTime;
          }
        }
      });
      if (compressionRace.status === 'detached') {
        return {
          toolFinalResponse: normalizedRaw,
          isCompressed: false,
          compressActiveMs
        };
      }
      const compressionResult = compressionRace.value;
      const { compressed: compressedContext, usage: compressionUsage } = compressionResult;
      let normalizedCompressedContext = normalizeToolResponseContent(compressedContext);

      if (compressionResult.isLossy === true && toolOutputSpillStore && !isStopping()) {
        const inheritedVisibility = resolveToolVisibility(tool);
        const effectiveInternalOnly = Boolean(internalOnly || inheritedVisibility?.internalOnly);
        const effectiveHideInUI = Boolean(hideInUI || inheritedVisibility?.hideInUI);
        const saveResult = await toolOutputSpillStore.save({
          content: normalizedRaw,
          toolName: tool.function.name || 'tool',
          callId: tool.id,
          format: compressionResult.sourceFormat ?? 'text',
          ...(effectiveInternalOnly ? { internalOnly: true } : {}),
          ...(effectiveHideInUI ? { hideInUI: true } : {})
        });
        if (saveResult.ok) {
          onPrimeSpillCache?.({
            content: normalizedRaw,
            metadata: saveResult.ref
          });
        }
        logger.info('Agent L1 tool output spilled', {
          toolName: tool.function.name || 'tool',
          compressionKind: compressionResult.compressionKind,
          rawChars: normalizedRaw.length,
          compressedChars: normalizedCompressedContext.length,
          spillSaved: saveResult.ok,
          ...(saveResult.ok
            ? { spillId: saveResult.ref.spillId, spillBytes: saveResult.ref.byteLength }
            : { failReason: saveResult.reason })
        });
        normalizedCompressedContext = attachSpillReference({
          compressed: normalizedCompressedContext,
          saveResult
        });
      }

      if (compressionUsage) {
        return {
          toolFinalResponse: normalizedCompressedContext,
          isCompressed: true,
          compressActiveMs,
          toolResponseCompress: {
            response: normalizedCompressedContext,
            modelName: modelData.name,
            usage: compressionUsage,
            requestIds: compressionResult.requestIds ?? [],
            seconds: +(compressActiveMs / 1000).toFixed(2)
          }
        };
      }

      return {
        toolFinalResponse: normalizedCompressedContext,
        isCompressed: normalizedCompressedContext !== normalizedRaw,
        compressActiveMs
      };
    };

    const buildToolContents = ({
      text,
      content,
      isCompressed = false,
      formatModelResponse
    }: {
      text: string;
      content?: ChatCompletionToolMessageContentPart[];
      isCompressed?: boolean;
      formatModelResponse?: (finalText: string) => string;
    }) => {
      const persistedContent = buildToolMessageContent({
        content,
        text,
        replaceText: isCompressed
      });
      const modelText = formatModelResponse ? formatModelResponse(text) : text;
      const modelContent = buildToolMessageContent({
        content,
        text: modelText,
        replaceText: isCompressed || Boolean(formatModelResponse)
      });
      return { persistedContent, modelContent };
    };

    // 处理 tool 里的交互
    if (childrenInteractiveParams) {
      let interactiveToolActiveMs = 0;
      let interactiveToolStartTime: number | undefined;
      let matchedAssistantIndex = -1;
      let matchedResumedCall: ChatCompletionMessageToolCall | undefined;
      const findResumedCall = (requireFunctionName: boolean) => {
        for (let i = requestMessages.length - 1; i >= 0; i--) {
          const message = requestMessages[i];
          if (
            message.role !== ChatCompletionRequestMessageRoleEnum.Assistant ||
            !message.tool_calls
          )
            continue;
          const found = message.tool_calls.findLast(
            (call) =>
              call.id === childrenInteractiveParams.toolCallId &&
              (!requireFunctionName ||
                call.function.name === childrenInteractiveParams.functionName)
          );
          if (found) {
            matchedAssistantIndex = i;
            matchedResumedCall = found;
            return;
          }
        }
      };
      if (childrenInteractiveParams.functionName) {
        findResumedCall(true);
      }
      if (!matchedResumedCall) {
        findResumedCall(false);
      }
      const resumedToolCall = matchedResumedCall ||
        // 兼容缺少 assistant tool_call 的旧交互快照；callId 仍能用于回填原工具卡片。
        {
          id: childrenInteractiveParams.toolCallId,
          type: 'function' as const,
          function: {
            name: childrenInteractiveParams.functionName ?? '',
            arguments: ''
          }
        };
      const resumedFunctionName =
        resumedToolCall.function.name || childrenInteractiveParams.functionName || undefined;
      const {
        result: {
          response,
          assistantMessages: toolAssistantMessages,
          assistantResponses: toolAssistantResponses,
          usages: toolUsages,
          interactive,
          stop,
          skipResponseCompress: interactiveSkipResponseCompress,
          errorMessage,
          metadata,
          subAgentRef,
          formatModelResponse,
          content: toolContentParts
        },
        caughtErrorMessage: interactiveToolErrorMessage
      } = await executeToolWithStopGrace(async () => {
        const startTime = Date.now();
        interactiveToolStartTime = startTime;
        try {
          return await onRunInteractiveTool({
            ...childrenInteractiveParams,
            call: resumedToolCall,
            messages: requestMessages
          });
        } finally {
          interactiveToolActiveMs += Date.now() - startTime;
          interactiveToolStartTime = undefined;
        }
      });
      const interactiveExecActiveMs =
        interactiveToolActiveMs +
        (interactiveToolStartTime === undefined ? 0 : Date.now() - interactiveToolStartTime);

      const {
        toolFinalResponse: interactiveFinalResponse,
        isCompressed: interactiveIsCompressed,
        compressActiveMs: interactiveCompressActiveMs,
        toolResponseCompress: interactiveToolCompress
      } = await compressAndSpillToolResponse({
        tool: resumedToolCall,
        response,
        skipResponseCompress: interactiveSkipResponseCompress
      });

      const { persistedContent: persistedToolContent, modelContent: modelToolContent } =
        buildToolContents({
          text: interactiveFinalResponse,
          content: toolContentParts,
          isCompressed: interactiveIsCompressed,
          formatModelResponse
        });
      onToolRunEnd?.({
        resumed: true,
        ...(childrenInteractiveParams.modelResponseId
          ? { modelResponseId: childrenInteractiveParams.modelResponseId }
          : {}),
        call: resumedToolCall,
        response: interactiveFinalResponse,
        content: persistedToolContent,
        assistantMessages: toolAssistantMessages,
        assistantResponses: toolAssistantResponses,
        errorMessage: interactiveToolErrorMessage || errorMessage,
        seconds: +((interactiveExecActiveMs + interactiveCompressActiveMs) / 1000).toFixed(2),
        usages: [
          ...toolUsages,
          ...(interactiveToolCompress ? [interactiveToolCompress.usage] : [])
        ],
        toolResponseCompress: interactiveToolCompress,
        metadata,
        subAgentRef,
        interactive: isStopping() ? undefined : interactive
      });

      // FastAgent 只使用 ChatItem 重建的上下文，旧交互中的 memory 快照不再参与恢复。
      // 仅单点替换本次恢复目标 assistant 轮次之后对应的首个 tool 消息，禁止全量覆写前序步骤同 call_0 的已完成结果。
      let targetToolMessageIndex = -1;
      if (matchedAssistantIndex >= 0) {
        for (let i = matchedAssistantIndex + 1; i < requestMessages.length; i++) {
          const item = requestMessages[i];
          if (item.role === ChatCompletionRequestMessageRoleEnum.Assistant) break;
          if (item.role === 'tool' && item.tool_call_id === childrenInteractiveParams.toolCallId) {
            targetToolMessageIndex = i;
            break;
          }
        }
      }
      if (matchedAssistantIndex === -1) {
        targetToolMessageIndex = requestMessages.findLastIndex(
          (item) =>
            item.role === 'tool' && item.tool_call_id === childrenInteractiveParams.toolCallId
        );
      }
      if (targetToolMessageIndex >= 0) {
        requestMessages = requestMessages.map((item, idx) =>
          idx === targetToolMessageIndex && item.role === 'tool'
            ? {
                ...item,
                content: modelToolContent
              }
            : item
        );
      }

      // child interactive 的 tool_call 在上一轮已经产生；恢复后需要把 tool response
      // 放进本轮 transcript，外层才能回填旧工具卡并保证后续 history 重建使用真实结果。
      assistantMessages.push({
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: childrenInteractiveParams.toolCallId,
        content: modelToolContent
      });
      assistantMessages.push(...filterEmptyAssistantMessages(toolAssistantMessages));
      // 相同 tool 触发了多次交互, 调用的 toolId 认为是相同的
      if (interactive && !isStopping()) {
        const pausedOwnership = {
          ...(childrenInteractiveParams.modelResponseId
            ? { modelResponseId: childrenInteractiveParams.modelResponseId }
            : {}),
          ...(resumedFunctionName ? { functionName: resumedFunctionName } : {})
        };
        pause = {
          interactive,
          toolCallId: childrenInteractiveParams.toolCallId,
          ...pausedOwnership,
          pausedTools: [
            {
              toolCallId: childrenInteractiveParams.toolCallId,
              ...pausedOwnership,
              interactive
            }
          ]
        };
      }

      if (pause || stop || isStopping() || childrenInteractiveParams.hasRemainingPausedTools) {
        return {
          requestIds: [],
          model: modelData.model,
          inputTokens: 0,
          outputTokens: 0,
          llmTotalPoints: 0,
          completeMessages: requestMessages,
          assistantMessages,
          pause,
          finish_reason: isStopping() ? 'close' : 'stop'
        };
      }

      // 正常完成该工具的响应，继续进行 LLM 调用
    }

    // Agent loop
    const requestIds: string[] = [];
    // 只在当前 loop 统计连续无正文的同批请求，压缩和单轮溢出重试不改变计数。
    let lastBatch:
      | {
          signature: string;
          count: number;
          calls: ChatCompletionMessageToolCall[];
        }
      | undefined;
    while (runTimes < maxRunAgentTimes) {
      if (isStopping()) {
        break;
      }
      if (consumeStep && !consumeStep()) {
        requestError = new Error(workflowScheduleMessages.stepLimit);
        break;
      }
      // 下一轮确实获准后再提示，避免暂停或预算耗尽时写入多余指令。
      const reminder =
        lastBatch?.count === repeatedBatchLimit
          ? await appendContinuationMessage(repeatedBatchReminder)
          : undefined;

      let stopAgentLoop = false;

      // 费用限制由 workflow 入口统一校验；这里保留单轮 usage 明细，便于上层累计。
      runTimes++;

      // 1. Context budget governance: L2 light prune (0 LLM) -> L3 sliding-window checkpoint
      {
        const mediaTokens = estimateMediaHeuristicTokens(requestMessages);
        const mightExceedL2OnInitialRound =
          requestMessagesTokenCount === undefined &&
          estimateRoughMessageChars(requestMessages) * 2 + mediaTokens >
            contextBudget.l2TriggerTokens;

        if (mightExceedL2OnInitialRound) {
          requestMessagesTokenCount = await countGptMessagesTokens({
            source: 'agent_context',
            messages: requestMessages,
            ...(body.tools?.length ? { tools: body.tools } : {})
          });
        }

        let skipL3AfterPrune = false;
        const knownEffectiveTokens =
          requestMessagesTokenCount !== undefined
            ? tokenCalibration.estimateEffectiveTokens({
                localTextTokens: requestMessagesTokenCount,
                mediaHeuristicTokens: mediaTokens
              })
            : undefined;

        if (
          knownEffectiveTokens !== undefined &&
          knownEffectiveTokens > contextBudget.l2TriggerTokens
        ) {
          const pruneRace = await raceWithLeafStopGrace({
            task: () =>
              pruneHistoryMessages({
                messages: requestMessages,
                tools: body.tools,
                triggerTokens: contextBudget.l2TriggerTokens,
                targetTokens: contextBudget.l2TargetTokens,
                currentTextTokens: requestMessagesTokenCount,
                calibrationRatio: tokenCalibration.getRatio(),
                spillStore: toolOutputSpillStore,
                getToolVisibility: resolveToolVisibility
              }),
            stopSignal,
            checkIsStopping: isAborted,
            graceMs: leafStopGraceMs
          });
          if (pruneRace.status === 'detached') {
            finish_reason = 'close';
            break;
          }
          const pruneResult = pruneRace.value;
          if (pruneResult?.pruned) {
            requestMessages = pruneResult.messages;
            requestMessagesTokenCount = pruneResult.afterTextTokens;
            tokenCalibration.reset();
            onAfterContextPrune?.({
              prunedToolCount: pruneResult.prunedToolCount,
              offloadedMediaCount: pruneResult.offloadedMediaCount,
              beforeTokens: pruneResult.beforeTokens,
              afterTokens: pruneResult.afterTokens,
              prunedToolCalls:
                Object.keys(pruneResult.prunedToolCalls).length > 0
                  ? pruneResult.prunedToolCalls
                  : undefined
            });
            if (pruneResult.afterTokens <= contextBudget.effectiveInputLimit) {
              skipL3AfterPrune = true;
            }
            logger.info('Agent L2 context prune completed', {
              model: modelData.model,
              beforeTokens: pruneResult.beforeTokens,
              afterTokens: pruneResult.afterTokens,
              prunedToolCount: pruneResult.prunedToolCount,
              offloadedMediaCount: pruneResult.offloadedMediaCount,
              skippedL3: skipL3AfterPrune
            });
          }
        }

        if (!skipL3AfterPrune) {
          const calibratedTokensForL3 =
            requestMessagesTokenCount !== undefined
              ? tokenCalibration.estimateEffectiveTokens({
                  localTextTokens: requestMessagesTokenCount,
                  mediaHeuristicTokens: estimateMediaHeuristicTokens(requestMessages)
                })
              : undefined;
          const activeSpillRefs = toolOutputSpillStore?.listActiveRefs?.();
          const compressRace = await runWithLeafGraceAndConcurrency({
            task: () =>
              onCompressContext({
                activePlan: getActivePlan?.(),
                ...(activeSpillRefs?.length ? { activeSpillRefs } : {}),
                getCheckpointContext,
                isAborted,
                stopSignal,
                messageTokens: calibratedTokensForL3,
                requestMessages,
                modelData,
                ...(typeof max_tokens === 'number' ? { maxTokens: max_tokens } : {}),
                reasoningEffort: body.reasoning_effort,
                tools: body.tools,
                userKey,
                teamId,
                retainTail: true
              })
          });
          if (compressRace.status === 'detached') {
            finish_reason = 'close';
            break;
          }
          const compressResult = compressRace.value;
          if (compressResult) {
            if (compressResult.hasCompressedContext) {
              requestMessages = compressResult.messages;
              requestMessagesTokenCount = compressResult.messageTokens ?? requestMessagesTokenCount;
              contextCheckpoint = compressResult.contextCheckpoint ?? contextCheckpoint;
              contextCheckpointTail = compressResult.contextCheckpointTail ?? contextCheckpointTail;
              tokenCalibration.reset();
              onAfterCompressContext?.({
                usage: compressResult.usage,
                requestIds: compressResult.requestIds,
                seconds: compressResult.seconds,
                contextCheckpoint: compressResult.contextCheckpoint,
                contextCheckpointTail: compressResult.contextCheckpointTail
              });
            } else if (
              requestMessagesTokenCount === undefined &&
              compressResult.messageTokens !== undefined
            ) {
              requestMessagesTokenCount = compressResult.messageTokens;
            }
          }
        }
      }

      if (isStopping()) {
        break;
      }

      // 2. Request LLM (含 L4 真实上下文溢出静默自愈，同一 responseId 最多无感重试一次)
      // 开始事件与计时延后到真正获准执行时触发，避免并发排队时间污染首字和模型运行耗时；
      // L4 重试复用同一 responseId 且只发一次开始事件，累计各次尝试的真实执行耗时。
      const responseId = getNanoid();
      let hasEmittedLLMStart = false;
      let activeAttemptElapsedMs = 0;
      let currentAttemptStartTime: number | undefined;
      let firstTokenElapsedMs: number | undefined;
      const getLLMActiveSeconds = () =>
        +(
          (activeAttemptElapsedMs +
            (currentAttemptStartTime === undefined ? 0 : Date.now() - currentAttemptStartTime)) /
          1000
        ).toFixed(2);

      let llmValue: Awaited<ReturnType<typeof createLLMResponse>> | undefined;
      let overflowRetried = false;
      let detachedDuringLLM = false;
      let retryCalls: AgentLoopUsage['calls'];
      let pendingOverflowRetryUsage:
        | {
            inputTokens: number;
            outputTokens: number;
            cacheReadTokens?: number;
            cacheCreationTokens?: number;
            totalPoints: number;
          }
        | undefined;
      let pendingOverflowRetryRequestId: string | undefined;

      while (true) {
        // L3 摘要或 L4 强制恢复可能替换整段历史。只补回本轮出站指令，不再次写入历史或发事件。
        const tail = requestMessages.at(-1);
        if (
          reminder &&
          !(tail?.role === reminder.role && tail.hideInUI && tail.content === reminder.content)
        ) {
          await appendRequestMessages(reminder);
        }
        const llmRequestLocalTextTokens = requestMessagesTokenCount;
        const llmRequestHadMedia = hasMultimodalMediaParts(requestMessages);
        const llmRace = await runWithLeafGraceAndConcurrency({
          task: async () => {
            const attemptStartTime = Date.now();
            currentAttemptStartTime = attemptStartTime;
            if (!hasEmittedLLMStart) {
              hasEmittedLLMStart = true;
              onLLMRequestStart?.({
                responseId,
                requestIndex: runTimes,
                modelName: modelData.name
              });
            }
            try {
              return await createLLMResponse({
                throwError: false,
                fileContext,
                body: {
                  ...body,
                  max_tokens,
                  model: modelData,
                  messages: requestMessages,
                  tool_choice: 'auto',
                  toolCallMode: modelData.config.toolChoice ? 'toolChoice' : 'prompt',
                  parallel_tool_calls: body.parallel_tool_calls ?? true
                },
                userKey,
                teamId,
                isAborted,
                signal: stopSignal,
                onReasoning: (event) => {
                  if (isStopping()) return;
                  firstTokenElapsedMs ??= activeAttemptElapsedMs + (Date.now() - attemptStartTime);
                  onReasoning?.(event);
                },
                onStreaming: (event) => {
                  if (isStopping()) return;
                  firstTokenElapsedMs ??= activeAttemptElapsedMs + (Date.now() - attemptStartTime);
                  onStreaming?.(event);
                },
                onToolCall,
                onToolParam
              });
            } finally {
              activeAttemptElapsedMs += Date.now() - attemptStartTime;
              currentAttemptStartTime = undefined;
            }
          }
        });
        if (llmRace.status === 'detached') {
          detachedDuringLLM = true;
          break;
        }

        const attempt = llmRace.value;
        const hasVisibleOutput =
          firstTokenElapsedMs !== undefined ||
          Boolean(attempt.answerText) ||
          Boolean(attempt.reasoningText) ||
          Boolean(attempt.toolCalls?.length);

        if (
          attempt.error &&
          !overflowRetried &&
          !hasVisibleOutput &&
          !isStopping() &&
          isContextOverflowError(attempt.error)
        ) {
          overflowRetried = true;
          if (attempt.requestId) {
            requestIds.push(attempt.requestId);
          }
          // 失败请求保留原有计价逻辑，统计使用模型层返回量。
          // 首次失败与后续重试各自独立按档计价。
          const reportedInputTokens = attempt.rawUsage?.prompt_tokens ?? 0;
          const reportedOutputTokens = attempt.rawUsage?.completion_tokens ?? 0;
          const reportedCacheReadTokens = attempt.rawUsage?.cache_read_tokens;
          const reportedCacheCreationTokens = attempt.rawUsage?.cache_write_tokens;
          if (reportedInputTokens > 0 || reportedOutputTokens > 0) {
            const failedPoints = attempt.usage.usedUserOpenAIKey
              ? 0
              : formatModelChars2Points({
                  model: modelData,
                  inputTokens: reportedInputTokens,
                  outputTokens: reportedOutputTokens,
                  cacheReadTokens: reportedCacheReadTokens ?? 0,
                  cacheCreationTokens: reportedCacheCreationTokens ?? 0
                }).totalPoints;
            inputTokens += reportedInputTokens;
            outputTokens += reportedOutputTokens;
            cacheReadTokens += reportedCacheReadTokens ?? 0;
            cacheCreationTokens += reportedCacheCreationTokens ?? 0;
            llmTotalPoints += failedPoints;
            pendingOverflowRetryUsage = {
              inputTokens: reportedInputTokens,
              outputTokens: reportedOutputTokens,
              cacheReadTokens: reportedCacheReadTokens,
              cacheCreationTokens: reportedCacheCreationTokens,
              totalPoints: failedPoints
            };
            pendingOverflowRetryRequestId = attempt.requestId;
          }

          retryCalls = modelCallCharges(attempt.usage, pendingOverflowRetryUsage?.totalPoints ?? 0);
          // L4 静默恢复：先执行激进 L2 剪枝，再执行强制激进 L3（含零成本紧急兜底），然后复用同一 responseId 重试。
          logger.info('Agent L4 context overflow recovery triggered', {
            model: modelData.model,
            runTimes,
            previousRequestId: attempt.requestId,
            estimatedTokens: requestMessagesTokenCount
          });
          const l4Prune = await pruneHistoryMessages({
            messages: requestMessages,
            tools: body.tools,
            triggerTokens: 0,
            targetTokens: Math.floor(contextBudget.l2TargetTokens * 0.7),
            currentTextTokens: requestMessagesTokenCount,
            calibrationRatio: tokenCalibration.getRatio(),
            spillStore: toolOutputSpillStore,
            getToolVisibility: resolveToolVisibility,
            aggressive: true
          });
          if (l4Prune.pruned) {
            requestMessages = l4Prune.messages;
            requestMessagesTokenCount = l4Prune.afterTextTokens;
            onAfterContextPrune?.({
              prunedToolCount: l4Prune.prunedToolCount,
              offloadedMediaCount: l4Prune.offloadedMediaCount,
              beforeTokens: l4Prune.beforeTokens,
              afterTokens: l4Prune.afterTokens,
              prunedToolCalls:
                Object.keys(l4Prune.prunedToolCalls).length > 0
                  ? l4Prune.prunedToolCalls
                  : undefined
            });
          }

          if (isStopping()) {
            detachedDuringLLM = true;
            break;
          }

          const activeSpillRefs = toolOutputSpillStore?.listActiveRefs?.();
          const l4CompressRace = await runWithLeafGraceAndConcurrency({
            task: () =>
              onCompressContext({
                activePlan: getActivePlan?.(),
                ...(activeSpillRefs?.length ? { activeSpillRefs } : {}),
                getCheckpointContext,
                isAborted,
                stopSignal,
                messageTokens: requestMessagesTokenCount,
                requestMessages,
                modelData,
                ...(typeof max_tokens === 'number' ? { maxTokens: max_tokens } : {}),
                reasoningEffort: body.reasoning_effort,
                tools: body.tools,
                userKey,
                teamId,
                retainTail: true,
                force: true,
                aggressive: true
              })
          });
          if (l4CompressRace.status === 'detached') {
            detachedDuringLLM = true;
            break;
          }
          const l4Compress = l4CompressRace.value;
          if (l4Compress?.hasCompressedContext) {
            requestMessages = l4Compress.messages;
            requestMessagesTokenCount = l4Compress.messageTokens ?? requestMessagesTokenCount;
            contextCheckpoint = l4Compress.contextCheckpoint ?? contextCheckpoint;
            contextCheckpointTail = l4Compress.contextCheckpointTail ?? contextCheckpointTail;
            tokenCalibration.reset();
            onAfterCompressContext?.({
              usage: l4Compress.usage,
              requestIds: l4Compress.requestIds,
              seconds: l4Compress.seconds,
              contextCheckpoint: l4Compress.contextCheckpoint,
              contextCheckpointTail: l4Compress.contextCheckpointTail
            });
          } else {
            tokenCalibration.reset();
          }
          if (isStopping()) {
            detachedDuringLLM = true;
            break;
          }
          continue;
        }

        if (!attempt.error && attempt.rawUsage?.prompt_tokens && llmRequestLocalTextTokens) {
          tokenCalibration.recordUpstreamUsage({
            rawPromptTokens: attempt.rawUsage.prompt_tokens,
            localTextTokens: llmRequestLocalTextTokens,
            hadContinuations: attempt.finish_reason === 'length',
            hadMedia: llmRequestHadMedia
          });
        }

        llmValue = attempt;
        break;
      }

      if (detachedDuringLLM || !llmValue) {
        if (retryCalls) {
          // 取消时复用同一 responseId 的 onLLMRequestEnd 完成结束事件与计费结算，确保账单、节点详情与汇总严格一致。
          onLLMRequestEnd?.({
            responseId,
            requestIndex: runTimes,
            modelName: modelData.name,
            requestId: pendingOverflowRetryRequestId || getNanoid(),
            finishReason: 'close',
            answerText: '',
            reasoningText: '',
            toolCalls: [],
            calls: retryCalls,
            usage: pendingOverflowRetryUsage,
            seconds: getLLMActiveSeconds()
          });
          pendingOverflowRetryUsage = undefined;
          pendingOverflowRetryRequestId = undefined;
        }
        finish_reason = 'close';
        break;
      }

      // 工具执行使用本轮最终发出（含可能的 L4 自愈）的请求快照，工具结果随后单独追加到 requestMessages。
      const cloneRequestMessages = requestMessages.slice();

      const {
        requestId,
        answerText: answer,
        reasoningText: reasoning,
        toolCalls = [],
        blockedToolCalls = {},
        usage,
        responseEmptyTip,
        assistantMessage: llmAssistantMessage,
        attachedMediaUrls,
        finish_reason: finishReason,
        error
      } = llmValue;
      const totalPoints = usage.usedUserOpenAIKey
        ? 0
        : formatModelChars2Points({
            model: modelData,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens
          }).totalPoints;
      // 未上报缓存 token 时保持 undefined，避免与未开启缓存计费的常规响应口径不一致。
      const combinedCacheReadTokens =
        usage.cacheReadTokens !== undefined ||
        pendingOverflowRetryUsage?.cacheReadTokens !== undefined
          ? (usage.cacheReadTokens ?? 0) + (pendingOverflowRetryUsage?.cacheReadTokens ?? 0)
          : undefined;
      const combinedCacheCreationTokens =
        usage.cacheCreationTokens !== undefined ||
        pendingOverflowRetryUsage?.cacheCreationTokens !== undefined
          ? (usage.cacheCreationTokens ?? 0) + (pendingOverflowRetryUsage?.cacheCreationTokens ?? 0)
          : undefined;
      const combinedStepUsage = {
        inputTokens: usage.inputTokens + (pendingOverflowRetryUsage?.inputTokens ?? 0),
        outputTokens: usage.outputTokens + (pendingOverflowRetryUsage?.outputTokens ?? 0),
        cacheReadTokens: combinedCacheReadTokens,
        cacheCreationTokens: combinedCacheCreationTokens,
        totalPoints: totalPoints + (pendingOverflowRetryUsage?.totalPoints ?? 0)
      };
      pendingOverflowRetryUsage = undefined;
      onLLMRequestEnd?.({
        responseId,
        assistantMessage: llmAssistantMessage,
        requestIndex: runTimes,
        modelName: modelData.name,
        requestId,
        finishReason,
        answerText: answer,
        reasoningText: reasoning || llmAssistantMessage?.reasoning_content,
        toolCalls,
        calls: [...(retryCalls ?? []), ...modelCallCharges(usage, totalPoints)],
        usage: combinedStepUsage,
        seconds: getLLMActiveSeconds(),
        firstTokenTime:
          firstTokenElapsedMs === undefined ? undefined : +(firstTokenElapsedMs / 1000).toFixed(2),
        error: error ?? responseEmptyTip
      });
      // 请求后赋值操作
      {
        finish_reason = finishReason;
        requestError = error;
        requestIds.push(requestId);

        // 错误响应也可能产生消耗，退出前先累计；每轮单独计价以兼容梯度计费。
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        cacheReadTokens += usage.cacheReadTokens ?? 0;
        cacheCreationTokens += usage.cacheCreationTokens ?? 0;
        llmTotalPoints += totalPoints;

        if (requestError) {
          break;
        }
        if (responseEmptyTip) {
          requestError = responseEmptyTip;
          break;
        }

        // 推送 AI 生成后的 assistantMessages
        if (llmAssistantMessage) {
          assistantMessages.push(llmAssistantMessage);
          await appendRequestMessages(llmAssistantMessage);
        }
      }

      if (toolCalls.length) {
        // 提示后先比较整批，再处理正文重置，避免模型附带正文绕过拦截。
        const signature = buildToolCallSignature(toolCalls, blockedToolCalls);
        const previous = lastBatch?.signature === signature ? lastBatch : undefined;
        const repeated = previous?.count === repeatedBatchLimit;

        // 3. Call tools
        const continuationMessages: string[] = [];
        type ToolRunResult = {
          tool: ChatCompletionMessageToolCall;
          interactive?: TChildrenResponse | AgentAskInteractive;
          stopLoop?: boolean;
          toolMessage: ChatCompletionMessageParam;
          toolAssistantMessages: ChatCompletionMessageParam[];
          continuationMessage?: string;
        };

        const blockedResponse = (reason: BlockedToolCallReason) => {
          if (reason === 'length')
            return parseI18nString(LLM_TOOL_CALL_ARGUMENTS_TRUNCATED_RESPONSE, lang);
          if (reason === 'invalid_args')
            return parseI18nString(LLM_TOOL_CALL_ARGUMENTS_INVALID_RESPONSE, lang);
          return MODERATION_BLOCKED_REPLACE_TEXT;
        };

        const runTool = async ({
          tool
        }: {
          tool: ChatCompletionMessageToolCall;
        }): Promise<ToolRunResult> => {
          // 统一拦截不可执行的工具调用（超长截断、非法参数、参数审核拦截）：
          // 不触发真实工具副作用，按原因回填固定文案，让模型在下一轮自主修正或继续。
          const blockedReason = blockedToolCalls[tool.id];
          if (blockedReason) {
            const response = blockedResponse(blockedReason);
            onToolRunEnd?.({
              call: tool,
              response,
              ...(blockedReason !== 'moderation' ? { errorMessage: response } : {}),
              assistantMessages: [],
              seconds: 0,
              usages: []
            });
            return {
              tool,
              toolMessage: {
                tool_call_id: tool.id,
                role: ChatCompletionRequestMessageRoleEnum.Tool,
                content: response
              } as ChatCompletionMessageParam,
              toolAssistantMessages: []
            };
          }

          let toolActiveMs = 0;
          let currentToolStartTime: number | undefined;
          const {
            result: {
              response,
              assistantMessages: toolAssistantMessages,
              assistantResponses: toolAssistantResponses,
              usages: toolUsages,
              interactive,
              stop: stopLoop,
              skipResponseCompress,
              errorMessage,
              hideInUI,
              internalOnly,
              continuationMessage,
              metadata,
              subAgentRef,
              formatModelResponse,
              content: toolContent
            },
            caughtErrorMessage: toolErrorMessage
          } = await executeToolWithStopGrace(
            async () => {
              const startTime = Date.now();
              currentToolStartTime = startTime;
              onToolRunStart?.({
                call: tool
              });
              try {
                return await onRunTool({
                  call: tool,
                  messages: cloneRequestMessages,
                  assistantMessage: llmAssistantMessage,
                  ...(attachedMediaUrls ? { attachedMediaUrls } : {})
                });
              } finally {
                toolActiveMs += Date.now() - startTime;
                currentToolStartTime = undefined;
              }
            },
            { skipResponseCompressOnFallback: true }
          );
          const toolExecActiveMs =
            toolActiveMs +
            (currentToolStartTime === undefined ? 0 : Date.now() - currentToolStartTime);
          if (hideInUI || internalOnly) {
            runtimeToolVisibility.set(tool, {
              ...(hideInUI ? { hideInUI: true } : {}),
              ...(internalOnly ? { internalOnly: true } : {})
            });
          }
          // Compress & spill tool response
          const { toolFinalResponse, toolResponseCompress, isCompressed, compressActiveMs } =
            await compressAndSpillToolResponse({
              tool,
              response,
              skipResponseCompress,
              hideInUI,
              internalOnly
            });

          // 工具返回结构化 content 时，保留最终展示/计费文本作为 text part；
          // 即使文本已被压缩，也完整保留 image_url 等非文本多模态 part；
          // 仅在构造发给父模型的 toolMessage 前应用 formatModelResponse（位于压缩之后），保持落库与 UI 展示纯净。
          const { persistedContent: persistedToolContent, modelContent: modelMessageContent } =
            buildToolContents({
              text: toolFinalResponse,
              content: toolContent,
              isCompressed,
              formatModelResponse
            });

          onToolRunEnd?.({
            call: tool,
            response: toolFinalResponse,
            content: persistedToolContent,
            assistantMessages: toolAssistantMessages,
            assistantResponses: toolAssistantResponses,
            ...(toolErrorMessage || errorMessage
              ? { errorMessage: toolErrorMessage || errorMessage }
              : {}),
            seconds: +((toolExecActiveMs + compressActiveMs) / 1000).toFixed(2),
            usages: [...toolUsages, ...(toolResponseCompress ? [toolResponseCompress.usage] : [])],
            toolResponseCompress,
            metadata,
            subAgentRef,
            hideInUI,
            ...(internalOnly ? { internalOnly: true } : {}),
            interactive: isStopping() ? undefined : interactive
          });

          return {
            tool,
            interactive,
            stopLoop,
            continuationMessage,
            toolMessage: {
              tool_call_id: tool.id,
              role: ChatCompletionRequestMessageRoleEnum.Tool,
              content: modelMessageContent
            } as ChatCompletionMessageParam,
            toolAssistantMessages: filterEmptyAssistantMessages(toolAssistantMessages)
          };
        };

        // 按 toolCalls 原始顺序写回工具结果，并收集同批次内全部暂停的工具，避免多工具并发暂停相互覆盖。
        const batchPausedTools: AgentLoopPausedTool<TChildrenResponse>[] = [];
        const appendToolRunResults = async (toolRunResults: ToolRunResult[]) => {
          for (const {
            tool,
            interactive,
            stopLoop,
            toolMessage,
            toolAssistantMessages,
            continuationMessage
          } of toolRunResults) {
            if (interactive && !isStopping()) {
              batchPausedTools.push({
                toolCallId: tool.id,
                modelResponseId: responseId,
                ...(tool.function.name ? { functionName: tool.function.name } : {}),
                interactive
              });
              pause = {
                toolCallId: batchPausedTools[0].toolCallId,
                modelResponseId: batchPausedTools[0].modelResponseId,
                ...(batchPausedTools[0].functionName
                  ? { functionName: batchPausedTools[0].functionName }
                  : {}),
                interactive: batchPausedTools[0].interactive,
                ...(batchPausedTools.length > 1 ? { pausedTools: [...batchPausedTools] } : {})
              };
            }
            if (stopLoop) {
              stopAgentLoop = true;
            }

            assistantMessages.push(toolMessage);
            await appendRequestMessages(toolMessage);
            // toolAssistantMessages 也需要记录成 AI 响应，所以这里需要推送。
            assistantMessages.push(...toolAssistantMessages);
            if (continuationMessage) continuationMessages.push(continuationMessage);
          }
        };

        const safeBatchToolSize = Math.max(1, batchToolSize);
        let toolIndex = 0;

        // 整批拦截必须早于第一个串行或并行工具，已产生的模型用量仍按本轮结算。
        while (!repeated && toolIndex < toolCalls.length) {
          const currentTool = toolCalls[toolIndex];

          // 只能串行的工具
          if (!canBatchTool(currentTool)) {
            const result = await runTool({
              tool: currentTool
            });
            await appendToolRunResults([result]);
            toolIndex++;

            // 交互或 stop 工具已经决定暂停当前 loop，不能再执行同一轮中排在后面的工具，
            // 否则会在用户回答前产生额外副作用，且恢复上下文无法准确反映实际执行顺序。
            if (pause || stopAgentLoop || isStopping()) {
              break;
            }
            continue;
          }

          // 可并行的工具一起执行
          const batchTools: ChatCompletionMessageToolCall[] = [];
          while (
            toolIndex < toolCalls.length &&
            batchTools.length < safeBatchToolSize &&
            canBatchTool(toolCalls[toolIndex])
          ) {
            batchTools.push(toolCalls[toolIndex]);
            toolIndex++;
          }

          const toolRunResults = await batchRun({
            arr: batchTools,
            fn: async (tool) =>
              runTool({
                tool
              }),
            batchSize: safeBatchToolSize
          });
          await appendToolRunResults(toolRunResults);

          // 同一并发批次已经启动的工具无法撤回，但后续批次不应在暂停信号后继续调度。
          if (pause || stopAgentLoop || isStopping()) {
            break;
          }
        }

        // 与暂停后剩余的调用一样，逐条配对未执行结果，保留审核及参数错误的原始提示。
        const skipMessage = repeated
          ? parseI18nString(repeatedBatchError, lang)
          : 'Tool was not executed because a preceding tool paused or stopped the loop.';
        for (; toolIndex < toolCalls.length; toolIndex++) {
          const tool = toolCalls[toolIndex];
          // 跳过时没有真实执行结果，按相同批次中的位置继承上次动态可见性，不能按跨轮变化的 ID 查找。
          if (repeated) {
            const visibility = runtimeToolVisibility.get(previous.calls[toolIndex]);
            if (visibility) runtimeToolVisibility.set(tool, visibility);
          }
          const reason = blockedToolCalls[tool.id];
          const response = isStopping()
            ? STOPPED_TOOL_RESPONSE_TEXT
            : repeated && reason
              ? blockedResponse(reason)
              : skipMessage;
          const toolMessage: ChatCompletionMessageParam = {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: tool.id,
            content: response
          };
          assistantMessages.push(toolMessage);
          await appendRequestMessages(toolMessage);
          onToolRunEnd?.({
            call: tool,
            response,
            seconds: 0,
            ...(repeated && { ...resolveToolVisibility(tool), usages: [] })
          });
        }
        if (repeated) {
          if (!isStopping()) requestError = new Error(skipMessage);
          break;
        }

        lastBatch = answer
          ? undefined
          : {
              signature,
              count: (previous?.count ?? 0) + 1,
              calls: toolCalls
            };

        // 先补齐同一 assistant 的全部工具结果，再追加 User，避免破坏工具调用配对。
        if (!pause && !stopAgentLoop && !isStopping()) {
          for (const content of continuationMessages) await appendContinuationMessage(content);
        }
      }

      // 暂停、工具显式停止和取消优先于业务完成判断。
      if (pause || stopAgentLoop || isStopping()) {
        break;
      }
      if (toolCalls.length > 0) {
        if (runTimes >= maxRunAgentTimes) {
          requestError = new Error(`Agent loop reached max run times: ${maxRunAgentTimes}`);
          break;
        }
        continue;
      }

      // 只有模型自然结束时，才由业务策略决定是否追加指令继续。
      lastBatch = undefined;
      try {
        if (!completionPolicy) break;
        const decision = await completionPolicy({ requestIndex: runTimes, answerText: answer });
        // 策略可能异步执行，等待期间的取消不能触发下一轮请求。
        if (isStopping() || decision.action === 'complete') {
          break;
        }
        // 续跑指令是服务端输入，按 User 角色落库；不伪造模型工具调用，也不提升为 System。
        await appendContinuationMessage(decision.message);
        if (runTimes >= maxRunAgentTimes) {
          requestError = new Error(`Agent loop reached max run times: ${maxRunAgentTimes}`);
          break;
        }
      } catch (error) {
        if (isUnrecoverableWorkflowPersistenceError(error)) throw error;
        requestError = error;
        break;
      }
    }

    return {
      requestIds,
      error: requestError,
      model: modelData.model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      llmTotalPoints,
      contextCheckpoint,
      contextCheckpointTail,
      completeMessages: requestMessages,
      assistantMessages,
      pause,
      finish_reason
    };
  } finally {
    exitScheduler?.();
  }
};
