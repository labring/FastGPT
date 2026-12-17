import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import {
  formatDataIdPrunedToolKey,
  formatSelfPrunedToolKey,
  formatTurnPrunedToolKey
} from '@fastgpt/global/core/chat/adapt';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { countGptMessagesTokens } from '../../../../common/string/tiktoken';
import { extractSpillIdFromToolResponse } from '../agentLoop/domain/systemTool/toolOutput/query';
import type { AgentToolOutputSpillStore } from '../agentLoop/domain/systemTool/toolOutput/store';
import { estimateMediaHeuristicTokens } from './budget';
import { APPROX_CHARS_PER_TOKEN } from './constants';

const MIN_PRUNABLE_TOOL_CHARS_NORMAL = 1500; // ~500 tokens
const MIN_PRUNABLE_TOOL_CHARS_AGGRESSIVE = 360; // ~120 tokens

/**
 * 轮次边界清理已完成历史轮的 `reasoning_content`。
 *
 * 只剥离最后一个 `user` 消息之前的历史 assistant 思考过程，完整保留当前活跃轮工具调用之间的
 * interleaved thinking。注意：DeepSeek 等思考模型在请求携带 `tools` 时强校验所有历史 assistant
 * 必须回传 `reasoning_content`，因此调用方仅应在无 `tools` 或模型不支持 reasoning 时启用本函数。
 */
export const stripCompletedTurnReasoning = ({
  messages
}: {
  messages: ChatCompletionMessageParam[];
}): {
  messages: ChatCompletionMessageParam[];
  strippedCount: number;
} => {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === ChatCompletionRequestMessageRoleEnum.User && !messages[i].hideInUI) {
      lastUserIndex = i;
      break;
    }
  }

  if (lastUserIndex <= 0) {
    return { messages, strippedCount: 0 };
  }

  let strippedCount = 0;
  const nextMessages = messages.map((message, index) => {
    if (
      index < lastUserIndex &&
      message.role === ChatCompletionRequestMessageRoleEnum.Assistant &&
      typeof message.reasoning_content === 'string' &&
      message.reasoning_content.length > 0
    ) {
      strippedCount++;
      const { reasoning_content: _removed, ...rest } = message;
      return rest;
    }
    return message;
  });

  return {
    messages: strippedCount > 0 ? nextMessages : messages,
    strippedCount
  };
};

const getMessageText = (content: ChatCompletionMessageParam['content']): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
};

const findProtectedTailStartIndex = ({
  messages,
  preserveRecentUserTurns
}: {
  messages: ChatCompletionMessageParam[];
  preserveRecentUserTurns: number;
}): number => {
  if (preserveRecentUserTurns <= 0) return messages.length;

  let seenUserTurns = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === ChatCompletionRequestMessageRoleEnum.User && !messages[i].hideInUI) {
      seenUserTurns++;
      if (seenUserTurns >= preserveRecentUserTurns) {
        return i;
      }
    }
  }

  return 0;
};

/**
 * 在单轮超长工具链（或最近 2 轮自身超预算）场景下，定位尾部最近 K 个 assistant 步骤的起点，
 * 既保护当前正在消费的尾部工作步，又允许回收同轮中更早期的巨型工具输出。
 */
const findProtectedRecentStepStartIndex = ({
  messages,
  preserveRecentAssistantSteps
}: {
  messages: ChatCompletionMessageParam[];
  preserveRecentAssistantSteps: number;
}): number => {
  if (preserveRecentAssistantSteps <= 0) return messages.length;

  let seenSteps = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === ChatCompletionRequestMessageRoleEnum.Assistant) {
      seenSteps++;
      if (seenSteps >= preserveRecentAssistantSteps) {
        return i;
      }
    }
  }

  return 0;
};

type ToolMessageMetadata = {
  toolCall?: ChatCompletionMessageToolCall;
  toolName: string;
  assistantHideInUI?: boolean;
  pruneKey: string;
};

/**
 * 沿消息序列前向扫描，为每条 `tool` 消息精确匹配所属邻近 `assistant.tool_calls`
 * 及与 `chats2GPTMessages` 完全一致的实例级剪枝键，彻底避免跨轮复用 `call_0` 互相覆写。
 */
const buildToolMessageMetadataMap = (
  messages: ChatCompletionMessageParam[]
): Map<number, ToolMessageMetadata> => {
  const result = new Map<number, ToolMessageMetadata>();
  const hasAnyDataId = messages.some((msg) => Boolean(msg.dataId));

  let turnIndex = 0;
  let activeCalls = new Map<string, ChatCompletionMessageToolCall>();
  let activeAssistantHideInUI = false;
  const occByDataIdCall = new Map<string, number>();
  const occBySelfCall = new Map<string, number>();
  const occByTurnCall = new Map<string, number>();

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === ChatCompletionRequestMessageRoleEnum.User && !message.hideInUI) {
      turnIndex++;
      activeCalls = new Map();
      activeAssistantHideInUI = false;
      continue;
    }

    if (message.role === ChatCompletionRequestMessageRoleEnum.Assistant) {
      activeCalls = new Map();
      activeAssistantHideInUI = Boolean(message.hideInUI);
      for (const call of message.tool_calls ?? []) {
        if (call.id) {
          activeCalls.set(call.id, call);
        }
      }
      continue;
    }

    if (message.role !== ChatCompletionRequestMessageRoleEnum.Tool) continue;

    const callId = message.tool_call_id || `tool_${i}`;
    const toolCall = activeCalls.get(callId);
    const toolName = toolCall?.function?.name || 'tool';

    let pruneKey: string;
    if (message.dataId) {
      const key = `${message.dataId}\0${callId}`;
      const occ = occByDataIdCall.get(key) ?? 0;
      occByDataIdCall.set(key, occ + 1);
      pruneKey = formatDataIdPrunedToolKey({ dataId: message.dataId, callId, occurrence: occ });
    } else if (hasAnyDataId) {
      const occ = occBySelfCall.get(callId) ?? 0;
      occBySelfCall.set(callId, occ + 1);
      pruneKey = formatSelfPrunedToolKey({ callId, occurrence: occ });
    } else {
      const key = `${turnIndex}\0${callId}`;
      const occ = occByTurnCall.get(key) ?? 0;
      occByTurnCall.set(key, occ + 1);
      pruneKey = formatTurnPrunedToolKey({ turnIndex, callId, occurrence: occ });
    }

    result.set(i, {
      toolCall,
      toolName,
      assistantHideInUI: activeAssistantHideInUI,
      pruneKey
    });
  }

  return result;
};

const offloadMediaContentParts = (
  content: ChatCompletionMessageParam['content']
): { content: ChatCompletionMessageParam['content']; offloadedCount: number } => {
  if (!Array.isArray(content)) {
    return { content, offloadedCount: 0 };
  }

  let offloadedCount = 0;
  const nextParts = content.map((part) => {
    if (part.type === 'image_url') {
      offloadedCount++;
      return {
        type: 'text' as const,
        text: '[Earlier image omitted to fit context]'
      };
    }
    if (part.type === 'input_audio') {
      offloadedCount++;
      return {
        type: 'text' as const,
        text: '[Earlier audio omitted to fit context]'
      };
    }
    if (part.type === 'video_url') {
      offloadedCount++;
      return {
        type: 'text' as const,
        text: '[Earlier video omitted to fit context]'
      };
    }
    return part;
  });

  if (offloadedCount === 0) {
    return { content, offloadedCount: 0 };
  }
  return { content: nextParts as ChatCompletionMessageParam['content'], offloadedCount };
};

const detectJsonFormat = (text: string): 'json' | 'text' => {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      return 'text';
    }
  }
  return 'text';
};

export type PruneHistoryMessagesResult = {
  pruned: boolean;
  messages: ChatCompletionMessageParam[];
  beforeTokens: number;
  afterTokens: number;
  afterTextTokens: number;
  prunedToolCount: number;
  offloadedMediaCount: number;
  prunedToolCalls: Record<string, string>;
};

/**
 * L2 历史滞回轻量剪枝（零 LLM 成本）：
 * 1. 保护 system/developer 与尾部最近 N 轮对话不动；
 * 2. 将保护窗口之外的旧大工具结果按内容寻址补落盘后收拢为单行占位（保留 spillId）；
 * 3. 卸载保护窗口之外的早期图片/音视频 part，结合独立媒体权重真实回落预算；
 * 4. 一次性滞回剪枝至 `targetTokens`（约 55%~60% 窗口），降回目标水位即停止并跳过 L3。
 */
export const pruneHistoryMessages = async ({
  messages,
  tools,
  triggerTokens,
  targetTokens,
  currentTextTokens,
  calibrationRatio = 1,
  spillStore,
  getToolVisibility,
  preserveRecentUserTurns = 2,
  aggressive = false
}: {
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  triggerTokens: number;
  targetTokens: number;
  currentTextTokens?: number;
  calibrationRatio?: number;
  spillStore?: AgentToolOutputSpillStore;
  getToolVisibility?: (
    call: ChatCompletionMessageToolCall
  ) => { internalOnly?: boolean; hideInUI?: boolean } | undefined;
  preserveRecentUserTurns?: number;
  aggressive?: boolean;
}): Promise<PruneHistoryMessagesResult> => {
  const textTokens =
    currentTextTokens ??
    (await countGptMessagesTokens({
      source: 'agent_compression',
      messages,
      ...(tools?.length ? { tools } : {})
    }));
  const mediaTokens = estimateMediaHeuristicTokens(messages);
  const beforeTokens = Math.ceil(textTokens * calibrationRatio) + mediaTokens;

  if (!aggressive && beforeTokens <= triggerTokens) {
    return {
      pruned: false,
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      afterTextTokens: textTokens,
      prunedToolCount: 0,
      offloadedMediaCount: 0,
      prunedToolCalls: {}
    };
  }

  const workingMessages = messages.slice();
  const prunedToolCalls: Record<string, string> = {};
  let prunedToolCount = 0;
  let offloadedMediaCount = 0;
  const toolMetaByIndex = buildToolMessageMetadataMap(workingMessages);

  const userTurnProtectedStart = aggressive
    ? findProtectedTailStartIndex({ messages: workingMessages, preserveRecentUserTurns: 1 })
    : findProtectedTailStartIndex({ messages: workingMessages, preserveRecentUserTurns });
  const recentStepProtectedStart = findProtectedRecentStepStartIndex({
    messages: workingMessages,
    preserveRecentAssistantSteps: aggressive ? 1 : 2
  });
  const minPrunableChars = aggressive
    ? MIN_PRUNABLE_TOOL_CHARS_AGGRESSIVE
    : MIN_PRUNABLE_TOOL_CHARS_NORMAL;

  let estimatedRunningTokens = beforeTokens;

  const pruneToolRange = async (startIndex: number, endIndex: number) => {
    for (let i = startIndex; i < endIndex; i++) {
      if (!aggressive && estimatedRunningTokens <= targetTokens) break;

      const message = workingMessages[i];
      if (message.role !== ChatCompletionRequestMessageRoleEnum.Tool) continue;

      const rawText = getMessageText(message.content);
      if (rawText.startsWith('[Tool output pruned to save context.')) continue;
      if (rawText.length < minPrunableChars && !Array.isArray(message.content)) continue;

      const callId = message.tool_call_id || `tool_${i}`;
      const toolMeta = toolMetaByIndex.get(i);
      const toolName = toolMeta?.toolName || 'tool';
      const visibility = toolMeta?.toolCall ? getToolVisibility?.(toolMeta.toolCall) : undefined;
      const internalOnly = Boolean(visibility?.internalOnly);
      const hideInUI = Boolean(visibility?.hideInUI || toolMeta?.assistantHideInUI);
      let spillId = extractSpillIdFromToolResponse(rawText);

      if (!spillId && spillStore && rawText.length >= minPrunableChars) {
        const saveResult = await spillStore.save({
          content: rawText,
          toolName,
          callId,
          format: detectJsonFormat(rawText),
          ...(internalOnly ? { internalOnly: true } : {}),
          ...(hideInUI ? { hideInUI: true } : {})
        });
        if (saveResult.ok) {
          spillId = saveResult.ref.spillId;
        }
      }

      const mediaOffload = offloadMediaContentParts(message.content);
      offloadedMediaCount += mediaOffload.offloadedCount;

      const compactText = spillId
        ? `[Tool output pruned to save context. tool=${toolName}, spillId=${spillId}. Call read_tool_output if you need exact details.]`
        : `[Tool output pruned to save context. tool=${toolName}. Preview: ${rawText.slice(0, 240).replace(/\s+/g, ' ').trim()}...]`;

      prunedToolCalls[
        toolMeta?.pruneKey ?? formatTurnPrunedToolKey({ turnIndex: 0, callId, occurrence: 0 })
      ] = compactText;

      workingMessages[i] = {
        ...message,
        content: compactText
      };
      prunedToolCount++;

      const savedChars = Math.max(0, rawText.length - compactText.length);
      const savedTokens =
        Math.floor(savedChars / APPROX_CHARS_PER_TOKEN) + mediaOffload.offloadedCount * 1000;
      estimatedRunningTokens = Math.max(0, estimatedRunningTokens - savedTokens);
    }
  };

  // 第一阶段：优先收拢最近 N 轮之外的历史旧工具结果（含 read_files/sandbox/dataset_search）。
  await pruneToolRange(0, userTurnProtectedStart);

  // 若单轮工具链极长导致最近 N 轮自身仍高于目标水位，再回收同轮更早期的工具结果（仍保护尾部最近工作步）。
  if (
    (aggressive || estimatedRunningTokens > targetTokens) &&
    recentStepProtectedStart > userTurnProtectedStart
  ) {
    await pruneToolRange(userTurnProtectedStart, recentStepProtectedStart);
  }

  // 第二阶段：若仍高于目标水位，卸载保护窗口外早期 user/assistant 消息中的多模态媒体 part。
  const mediaOffloadEndIndex = Math.max(userTurnProtectedStart, recentStepProtectedStart);
  if (aggressive || estimatedRunningTokens > targetTokens) {
    for (let i = 0; i < mediaOffloadEndIndex; i++) {
      if (!aggressive && estimatedRunningTokens <= targetTokens) break;

      const message = workingMessages[i];
      if (
        message.role === ChatCompletionRequestMessageRoleEnum.System ||
        message.role === ChatCompletionRequestMessageRoleEnum.Developer ||
        message.role === ChatCompletionRequestMessageRoleEnum.Tool
      ) {
        continue;
      }

      if (!Array.isArray(message.content)) continue;
      const mediaOffload = offloadMediaContentParts(message.content);
      if (mediaOffload.offloadedCount === 0) continue;

      workingMessages[i] = {
        ...message,
        content: mediaOffload.content
      } as ChatCompletionMessageParam;
      offloadedMediaCount += mediaOffload.offloadedCount;
      estimatedRunningTokens = Math.max(
        0,
        estimatedRunningTokens - mediaOffload.offloadedCount * 1000
      );
    }
  }

  if (prunedToolCount === 0 && offloadedMediaCount === 0) {
    return {
      pruned: false,
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      afterTextTokens: textTokens,
      prunedToolCount: 0,
      offloadedMediaCount: 0,
      prunedToolCalls
    };
  }

  const afterTextTokens = await countGptMessagesTokens({
    source: 'agent_compression',
    messages: workingMessages,
    ...(tools?.length ? { tools } : {})
  });
  const afterMediaTokens = estimateMediaHeuristicTokens(workingMessages);
  const afterTokens = Math.ceil(afterTextTokens * calibrationRatio) + afterMediaTokens;

  return {
    pruned: true,
    messages: workingMessages,
    beforeTokens,
    afterTokens,
    afterTextTokens,
    prunedToolCount,
    offloadedMediaCount,
    prunedToolCalls
  };
};
