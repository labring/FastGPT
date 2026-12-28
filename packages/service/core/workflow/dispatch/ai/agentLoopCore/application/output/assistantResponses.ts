import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';

/** 从单条 AI 响应步骤列表中逆序解析暂停工具的归属（modelResponseId + functionName），供 Agent 与 ToolCall 共用。 */
export const resolvePausedToolOwnershipFromValues = (
  values: readonly AIChatItemValueItemType[],
  toolCallId: string
): { modelResponseId?: string; functionName?: string } => {
  const isUnresolved = (response?: string | null) =>
    response === undefined || response === null || response === '' || response === 'none';
  let fallbackToolOwnership: { modelResponseId?: string; functionName?: string } | undefined;
  let fallbackCallIdResponseId: string | undefined;

  for (let i = values.length - 1; i >= 0; i--) {
    const item = values[i];
    if (item.displayOnly) continue;
    const matchedTool =
      item.tools?.find((tool) => tool.id === toolCallId) ??
      (item.tool?.id === toolCallId ? item.tool : undefined);
    if (matchedTool) {
      const ownership = {
        ...(item.modelResponseId ? { modelResponseId: item.modelResponseId } : {}),
        ...(matchedTool.functionName ? { functionName: matchedTool.functionName } : {})
      };
      if (isUnresolved(matchedTool.response)) {
        return ownership;
      }
      fallbackToolOwnership ??= ownership;
      continue;
    }
    if (
      !fallbackCallIdResponseId &&
      item.toolCallIds?.includes(toolCallId) &&
      item.modelResponseId
    ) {
      fallbackCallIdResponseId = item.modelResponseId;
    }
  }
  return (
    fallbackToolOwnership ??
    (fallbackCallIdResponseId ? { modelResponseId: fallbackCallIdResponseId } : {})
  );
};

/** 从恢复 transcript 逆序定位最近 AI 消息中未决暂停工具的归属。 */
export const resolvePausedToolOwnershipFromTranscript = (
  transcript: readonly ChatItemMiniType[],
  toolCallId: string
): { modelResponseId?: string; functionName?: string } => {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const msg = transcript[i];
    if (msg.obj !== ChatRoleEnum.AI) continue;
    const ownership = resolvePausedToolOwnershipFromValues(msg.value, toolCallId);
    if (ownership.modelResponseId || ownership.functionName) {
      return ownership;
    }
  }
  return {};
};

/**
 * 从结构化 assistantResponses 中提取纯文本节点输出。
 * workflow output 只需要文本，但聊天记录仍保留结构化内容。
 */
export const getAgentLoopCorePersistedTextOutput = (
  assistantResponses: AIChatItemValueItemType[]
) =>
  assistantResponses
    .filter((item) => item.text?.content)
    .map((item) => item.text!.content)
    .join('');

/**
 * 生成节点结束态需要的 assistantResponses 和纯文本输出。
 * 调用方传入本轮已收集的 assistantResponses，core 负责补齐缺失片段并返回节点 output 文本。
 * 交互恢复轮支持传入暂停前已累积的 previousAssistantResponses，使节点最终 answerText 覆盖完整循环输出，
 * 同时保持本轮落库的 assistantResponses 仅包含当前恢复轮增量。
 */
export const buildAgentLoopCoreFinalAssistantOutput = ({
  assistantResponses,
  previousAssistantResponses = [],
  finalText,
  reasoningText,
  hideReason
}: {
  assistantResponses: AIChatItemValueItemType[];
  previousAssistantResponses?: AIChatItemValueItemType[];
  finalText?: string;
  reasoningText?: string;
  hideReason?: boolean;
}) => {
  if (finalText) {
    const persistedText = getAgentLoopCorePersistedTextOutput(assistantResponses);
    if (finalText !== persistedText && !persistedText.endsWith(finalText)) {
      const persistedReasoning = assistantResponses
        .filter((item) => item.reasoning?.content)
        .map((item) => item.reasoning!.content)
        .join('');
      const missingReasoning =
        reasoningText &&
        reasoningText !== persistedReasoning &&
        !persistedReasoning.endsWith(reasoningText)
          ? persistedReasoning && reasoningText.startsWith(persistedReasoning)
            ? reasoningText.slice(persistedReasoning.length)
            : reasoningText
          : '';
      const missingText =
        persistedText && finalText.startsWith(persistedText)
          ? finalText.slice(persistedText.length)
          : finalText;
      assistantResponses.push({
        ...(missingReasoning
          ? {
              reasoning: {
                content: missingReasoning
              },
              ...(hideReason ? { hideReason: true } : {})
            }
          : {}),
        text: {
          content: missingText
        }
      });
    }
  }

  return {
    assistantResponses,
    answerText: getAgentLoopCorePersistedTextOutput([
      ...previousAssistantResponses,
      ...assistantResponses
    ])
  };
};
