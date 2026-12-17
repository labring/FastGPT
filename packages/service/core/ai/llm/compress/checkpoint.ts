import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { countGptMessagesTokensBatch, countPromptTokens } from '../../../../common/string/tiktoken';
import {
  APPROX_CHARS_PER_TOKEN,
  FINAL_HEAD_RATIO,
  hasContextCheckpointTags,
  TRUNCATED_MARKER
} from './constants';
import { getCompressRequestMessagesUserPrompt } from './prompt';

/** 持久化自包含尾部快照的体积硬上限（128 KiB），防止 MongoDB 单文档膨胀。 */
export const CHECKPOINT_TAIL_MAX_BYTES = 128 * 1024;

const INLINE_DATA_URL_PATTERN = /^data:[^;]+;base64,/i;
const CHAT_MESSAGE_FRAMING_OVERHEAD_TOKENS = 32;

// 只用于切分和兜底截断前的粗估；最终是否超限仍以真实 token 统计为准。
const getApproxCharBudget = (tokenLimit: number) =>
  Math.max(0, Math.floor(tokenLimit * APPROX_CHARS_PER_TOKEN));

/**
 * 按字符预算做轻量截断，并保留头尾信息。
 */
const truncateByChars = (content: string, charBudget: number) => {
  if (content.length <= charBudget) return content;
  if (charBudget <= TRUNCATED_MARKER.length) return content.slice(0, Math.max(0, charBudget));

  const availableCharBudget = charBudget - TRUNCATED_MARKER.length;
  const headLength = Math.floor(availableCharBudget * FINAL_HEAD_RATIO);
  const tailLength = availableCharBudget - headLength;
  return [content.slice(0, headLength).trim(), content.slice(-tailLength).trim()]
    .filter(Boolean)
    .join(TRUNCATED_MARKER);
};

/**
 * 在最终输出或摘要输入仍超预算时做结构感知头尾截断。
 */
export const truncateContentByHeadTail = ({
  content,
  compressedTokenLimit,
  currentTokens
}: {
  content: string;
  compressedTokenLimit: number;
  currentTokens?: number;
}) => {
  const tokenRatioCharBudget =
    currentTokens && currentTokens > compressedTokenLimit
      ? Math.floor(content.length * (compressedTokenLimit / currentTokens) * 0.9)
      : Number.POSITIVE_INFINITY;
  const charBudget = Math.min(getApproxCharBudget(compressedTokenLimit), tokenRatioCharBudget);
  if (charBudget <= TRUNCATED_MARKER.length) {
    return content.slice(0, Math.max(0, charBudget)).trim();
  }

  const availableCharBudget = charBudget - TRUNCATED_MARKER.length;
  if (content.length <= availableCharBudget) {
    return content.trim();
  }

  const headBudget = Math.floor(availableCharBudget * FINAL_HEAD_RATIO);
  const tailBudget = availableCharBudget - headBudget;
  const sections = content
    .trim()
    .split(/\n{2,}/)
    .map((section) => section.trim())
    .filter(Boolean);

  if (sections.length <= 1) {
    return [content.slice(0, headBudget).trim(), content.slice(-tailBudget).trim()]
      .filter(Boolean)
      .join(TRUNCATED_MARKER);
  }

  const headSections: string[] = [];
  let headLength = 0;
  for (const section of sections) {
    const nextLength = headLength + section.length + (headSections.length ? 2 : 0);
    if (nextLength > headBudget) break;
    headSections.push(section);
    headLength = nextLength;
  }

  const tailSections: string[] = [];
  let tailLength = 0;
  for (let i = sections.length - 1; i >= 0; i--) {
    const section = sections[i];
    const nextLength = tailLength + section.length + (tailSections.length ? 2 : 0);
    if (nextLength > tailBudget) break;
    tailSections.unshift(section);
    tailLength = nextLength;
  }

  const head =
    headSections.join('\n\n') || sections[0]?.slice(0, Math.max(0, headBudget)).trim() || '';
  const tail =
    tailSections.join('\n\n') || sections.at(-1)?.slice(-Math.max(0, tailBudget)).trim() || '';

  return [head, tail].filter(Boolean).join(TRUNCATED_MARKER).trim();
};

/**
 * 基于真实 tokenizer 将文本收敛到 `tokenLimit` 以内，兼顾中文/高密度符号与多字节编码。
 */
export const shrinkContentToTokenBudget = async ({
  content,
  tokenLimit
}: {
  content: string;
  tokenLimit: number;
}) => {
  let candidate = content.trim();
  let currentTokens = await countPromptTokens(candidate, { source: 'agent_compression' });
  if (currentTokens <= tokenLimit) return candidate;

  let budget = tokenLimit;
  for (let round = 0; round < 8 && currentTokens > tokenLimit; round++) {
    candidate = truncateContentByHeadTail({
      content: candidate,
      compressedTokenLimit: budget,
      currentTokens
    });
    currentTokens = await countPromptTokens(candidate, { source: 'agent_compression' });
    budget = Math.max(1, Math.floor(budget * 0.82));
  }

  let charBudget = Math.min(
    candidate.length,
    Math.max(1, Math.floor(candidate.length * (tokenLimit / Math.max(1, currentTokens)) * 0.85))
  );
  while (currentTokens > tokenLimit && charBudget > 0) {
    candidate = truncateByChars(candidate, charBudget).trim();
    currentTokens = await countPromptTokens(candidate, { source: 'agent_compression' });
    charBudget = Math.floor(charBudget * 0.72);
  }

  return candidate;
};

type AtomicMessageUnit = {
  messages: ChatCompletionMessageParam[];
  startsWithUser: boolean;
};

/**
 * 将非 system/developer 历史按原子边界分组，确保 `assistant(tool_calls)` 与对应全部 `tool` 响应
 * 永远绑定在同一原子单元中，切分时绝不拆散工具配对导致 LLM API 协议报错。
 */
export const groupMessagesIntoAtomicUnits = (
  messages: ChatCompletionMessageParam[]
): AtomicMessageUnit[] => {
  const units: AtomicMessageUnit[] = [];
  let index = 0;

  while (index < messages.length) {
    const current = messages[index];

    if (
      current.role === ChatCompletionRequestMessageRoleEnum.Assistant &&
      current.tool_calls &&
      current.tool_calls.length > 0
    ) {
      const expectedCallIds = new Set(current.tool_calls.map((call) => call.id));
      const group: ChatCompletionMessageParam[] = [current];
      index++;

      while (index < messages.length) {
        const candidate = messages[index];
        if (
          candidate.role === ChatCompletionRequestMessageRoleEnum.Tool &&
          (!candidate.tool_call_id || expectedCallIds.has(candidate.tool_call_id))
        ) {
          group.push(candidate);
          index++;
          continue;
        }
        break;
      }

      units.push({ messages: group, startsWithUser: false });
      continue;
    }

    units.push({
      messages: [current],
      startsWithUser:
        current.role === ChatCompletionRequestMessageRoleEnum.User && !current.hideInUI
    });
    index++;
  }

  return units;
};

/**
 * 将 `otherMessages` 切分为待摘要前缀 `prefixToCompact` 与逐字保留的近期尾部 `retainedTail`（及对应的持久化热尾 `sanitizedTail`）。
 * - 优先在 `role === 'user'` 轮边界切分，降低跨轮回放与 `filterGPTMessageByMaxContext` 边界复杂度；
 * - 若整段历史处于单个活跃工具轮次中，退化到原子工具组边界切分；
 * - **在生成摘要之前**先按 `maxTailBytes`（默认 128 KiB）确定可完整持久化的原子尾部，任何放不进持久化热尾的单元
 *   （如 140 KiB 超长用户请求）都会提前回流到 `prefixToCompact` 参与摘要，彻底杜绝“摘要跳过但持久化被裁掉”的丢消息缺陷。
 */
export const splitPrefixAndRetainedTail = async ({
  otherMessages,
  retainTailTokens,
  maxTailBytes = CHECKPOINT_TAIL_MAX_BYTES
}: {
  otherMessages: ChatCompletionMessageParam[];
  retainTailTokens: number;
  maxTailBytes?: number;
}): Promise<{
  prefixToCompact: ChatCompletionMessageParam[];
  retainedTail: ChatCompletionMessageParam[];
  sanitizedTail: ChatCompletionMessageParam[];
}> => {
  if (retainTailTokens <= 0 || otherMessages.length <= 1) {
    return {
      prefixToCompact: otherMessages,
      retainedTail: [],
      sanitizedTail: []
    };
  }

  const units = groupMessagesIntoAtomicUnits(otherMessages);
  if (units.length <= 1) {
    return {
      prefixToCompact: otherMessages,
      retainedTail: [],
      sanitizedTail: []
    };
  }

  const unitTokenCounts = await countGptMessagesTokensBatch(
    units.map((unit) => unit.messages),
    'agent_compression'
  );

  let accumulatedTailTokens = 0;
  let candidateStartUnitIndex = units.length;

  for (let i = units.length - 1; i >= 1; i--) {
    const nextTokens = accumulatedTailTokens + (unitTokenCounts[i] ?? 0);
    if (nextTokens > retainTailTokens && candidateStartUnitIndex < units.length) {
      break;
    }
    accumulatedTailTokens = nextTokens;
    candidateStartUnitIndex = i;
  }

  if (candidateStartUnitIndex <= 0 || candidateStartUnitIndex >= units.length) {
    return {
      prefixToCompact: otherMessages,
      retainedTail: [],
      sanitizedTail: []
    };
  }

  // 优先向右对齐到最近的 user 轮起点（避免前导非 user 尾部），前提是保留后尾部仍非空。
  let alignedIndex = candidateStartUnitIndex;
  if (!units[alignedIndex]?.startsWithUser) {
    for (let i = alignedIndex + 1; i < units.length; i++) {
      if (units[i].startsWithUser) {
        alignedIndex = i;
        break;
      }
    }
  }

  // 在摘要前校验持久化 128 KiB 预算：放不进持久化热尾的原子单元一律前移回 prefixToCompact 参与摘要。
  while (alignedIndex < units.length) {
    const candidateTail = units.slice(alignedIndex).flatMap((unit) => unit.messages);
    const preparedTail = prepareCheckpointTailMessages(candidateTail);
    const tailBytes = Buffer.byteLength(JSON.stringify(preparedTail), 'utf-8');
    if (tailBytes <= maxTailBytes) {
      const prefixToCompact = units.slice(0, alignedIndex).flatMap((unit) => unit.messages);
      if (prefixToCompact.length === 0) {
        return {
          prefixToCompact: otherMessages,
          retainedTail: [],
          sanitizedTail: []
        };
      }
      return {
        prefixToCompact,
        retainedTail: candidateTail,
        sanitizedTail: preparedTail
      };
    }
    alignedIndex++;
  }

  return {
    prefixToCompact: otherMessages,
    retainedTail: [],
    sanitizedTail: []
  };
};

const stripInlineBase64FromMessage = (
  message: ChatCompletionMessageParam
): ChatCompletionMessageParam => {
  const { dataId: _droppedDataId, ...withoutDataId } = message;
  // 保留热尾 assistant 上的 reasoning_content，满足 DeepSeek 等思考模型在带 tools 回放时的字段强校验；
  // 整体仍受 sanitizeCheckpointTailForPersistence 的 128 KiB 字节上限约束，不支持思考的模型在 adapt/utils 层按 reserveReason/supportReason 过滤。
  const baseMessage = withoutDataId as ChatCompletionMessageParam;

  if (!('content' in baseMessage) || !Array.isArray(baseMessage.content)) {
    return baseMessage;
  }

  const sanitizedParts = baseMessage.content.map((part) => {
    if (part.type === 'image_url' && INLINE_DATA_URL_PATTERN.test(part.image_url.url)) {
      return {
        type: 'text' as const,
        text: '[Inline base64 image omitted from checkpoint tail]'
      };
    }
    // OpenAI input_audio.data 为裸 base64 字节（无 data: 前缀且无 URL 变体），需无条件剥离以防撑爆 128 KiB 热尾上限。
    if (part.type === 'input_audio' && part.input_audio.data.length > 0) {
      return {
        type: 'text' as const,
        text: '[Inline base64 audio omitted from checkpoint tail]'
      };
    }
    if (part.type === 'video_url' && INLINE_DATA_URL_PATTERN.test(part.video_url.url)) {
      return {
        type: 'text' as const,
        text: '[Inline base64 video omitted from checkpoint tail]'
      };
    }
    return part;
  });

  return {
    ...baseMessage,
    content: sanitizedParts
  } as ChatCompletionMessageParam;
};

const isCheckpointMessage = (message: ChatCompletionMessageParam) =>
  message.role === ChatCompletionRequestMessageRoleEnum.User &&
  message.hideInUI === true &&
  typeof message.content === 'string' &&
  hasContextCheckpointTags(message.content);

const prepareCheckpointTailMessages = (
  messages: ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] =>
  messages
    // 仅按真实 checkpoint 身份去重，完整保留服务端隐藏续跑指令（hideInUI=true 的普通 userMessage）。
    .filter((msg) => !isCheckpointMessage(msg))
    .map(stripInlineBase64FromMessage);

/**
 * 规整用于写入 `ChatItem.value.contextCheckpointTail` 的自包含尾部快照：
 * - 去除旧 `<context_checkpoint>` 消息、`dataId` 与内联 base64，保留服务端续跑 userMessage 与 assistant `reasoning_content`（兼容 DeepSeek 等带 tools 思考模型回放）；
 * - 强制受 `maxBytes`（默认 128 KiB）约束，超限时从最旧原子单元开始裁剪，保证不会撑爆 MongoDB 单文档。
 */
export const sanitizeCheckpointTailForPersistence = ({
  messages,
  maxBytes = CHECKPOINT_TAIL_MAX_BYTES
}: {
  messages: ChatCompletionMessageParam[];
  maxBytes?: number;
}): ChatCompletionMessageParam[] => {
  const filtered = prepareCheckpointTailMessages(messages);

  const units = groupMessagesIntoAtomicUnits(filtered);
  let start = 0;

  while (start < units.length) {
    const candidate = units.slice(start).flatMap((unit) => unit.messages);
    const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf-8');
    if (bytes <= maxBytes) {
      return candidate;
    }
    start++;
  }

  return [];
};

const renderCompactPlainTranscript = ({
  messages
}: {
  messages: ChatCompletionMessageParam[];
}): string => {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === ChatCompletionRequestMessageRoleEnum.User) {
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ')
            : '';
      if (text.trim()) lines.push(`USER: ${text.trim()}`);
      continue;
    }

    if (msg.role === ChatCompletionRequestMessageRoleEnum.Assistant) {
      const text =
        typeof msg.content === 'string'
          ? msg.content.trim()
          : Array.isArray(msg.content)
            ? msg.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join(' ')
                .trim()
            : '';
      const calls = (msg.tool_calls ?? [])
        .map((c) => `${c.function.name}(${c.function.arguments || '{}'})`)
        .join('; ');
      const body = [text, calls ? `TOOLS: ${calls}` : ''].filter(Boolean).join('\n');
      if (body) lines.push(`ASSISTANT: ${body}`);
      continue;
    }

    if (msg.role === ChatCompletionRequestMessageRoleEnum.Tool) {
      const text =
        typeof msg.content === 'string'
          ? msg.content.trim()
          : Array.isArray(msg.content)
            ? msg.content
                .map((p) => (p.type === 'text' ? p.text : `[${p.type}]`))
                .join(' ')
                .trim()
            : '';
      if (text) {
        const bounded =
          text.length > 2000 ? `${text.slice(0, 1200)} ... ${text.slice(-600)}` : text;
        lines.push(`TOOL_RESULT: ${bounded}`);
      }
    }
  }

  return lines.join('\n\n');
};

/**
 * 构造受真实 tokenizer 硬输入上限保护的 L3 摘要 User Prompt：
 * - 为固定 system prompt、输出预算块与对话 framing 预留空间；
 * - 常规体量沿用现有标准格式；
 * - 超过预算时切换紧凑纯文本并复用真实 tokenizer 收敛逻辑（`shrinkContentToTokenBudget`），
 *   确保中文、多字节符号及超长历史均严格不超摘要请求预算。
 */
export const buildBoundedCheckpointUserPrompt = async ({
  messages,
  outputTokenLimit,
  maxInputTokens,
  systemPrompt
}: {
  messages: ChatCompletionMessageParam[];
  outputTokenLimit?: number;
  maxInputTokens?: number;
  systemPrompt?: string;
}): Promise<string> => {
  const standardPrompt = await getCompressRequestMessagesUserPrompt({
    messages,
    outputTokenLimit
  });

  if (!maxInputTokens || maxInputTokens <= 0) {
    return standardPrompt;
  }

  const systemPromptTokens = systemPrompt
    ? await countPromptTokens(systemPrompt, { source: 'agent_compression' })
    : 0;
  const effectiveUserTokenLimit = Math.max(
    128,
    maxInputTokens - systemPromptTokens - CHAT_MESSAGE_FRAMING_OVERHEAD_TOKENS
  );

  const standardTokens = await countPromptTokens(standardPrompt, { source: 'agent_compression' });
  if (standardTokens <= effectiveUserTokenLimit) {
    return standardPrompt;
  }

  const buildWrappedPrompt = (transcript: string) =>
    `<histories>\n${transcript}\n</histories>\n\n${outputTokenLimit ? `<output_budget>\nTarget maximum output tokens: ${outputTokenLimit}. Use compact bullets and omit nonessential prose.\n</output_budget>\n\n` : ''}请执行历史上下文 checkpoint 压缩，只输出 <context_checkpoint>...</context_checkpoint>。\n`;

  const wrapperTokens = await countPromptTokens(buildWrappedPrompt(''), {
    source: 'agent_compression'
  });
  let transcriptTokenLimit = Math.max(64, effectiveUserTokenLimit - wrapperTokens);
  const rawCompactTranscript = renderCompactPlainTranscript({ messages });

  let boundedTranscript = await shrinkContentToTokenBudget({
    content: rawCompactTranscript,
    tokenLimit: transcriptTokenLimit
  });
  let finalPrompt = buildWrappedPrompt(boundedTranscript);
  let finalTokens = await countPromptTokens(finalPrompt, { source: 'agent_compression' });

  // 二次兜底校验：避免外层标签边界 BPE 合并导致最终 prompt 略微超出预算。
  for (let round = 0; round < 3 && finalTokens > effectiveUserTokenLimit; round++) {
    const overflow = finalTokens - effectiveUserTokenLimit;
    transcriptTokenLimit = Math.max(32, transcriptTokenLimit - overflow - 16);
    boundedTranscript = await shrinkContentToTokenBudget({
      content: boundedTranscript,
      tokenLimit: transcriptTokenLimit
    });
    finalPrompt = buildWrappedPrompt(boundedTranscript);
    finalTokens = await countPromptTokens(finalPrompt, { source: 'agent_compression' });
  }

  return finalPrompt;
};
