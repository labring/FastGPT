import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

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
