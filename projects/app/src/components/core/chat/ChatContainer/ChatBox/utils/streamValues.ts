import { cloneDeep } from 'lodash-es';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import type { generatingMessageProps } from '../../type';
import { getChatValueTools } from '../components/AIChatBubble/utils';
import { parseClientInteractiveCard } from './interactiveCard';
import { shouldAppendResumeInteractive } from './resume';

/**
 * 将单条 SSE 增量事件纯函数式归约到 `AIChatItemValueItemType[]`。
 * 根 AI 气泡（`useChatGenerate`）、`PluginRunBox` 与任意层级子 Agent 实时轨迹（`subAgentStreamStore`）
 * 共用同一套状态机，避免维护多套内容增量逻辑。
 */
export const applyChatStreamEvent = (
  values: AIChatItemValueItemType[],
  message: generatingMessageProps
): AIChatItemValueItemType[] => {
  const {
    responseValueId,
    event,
    text = '',
    reasoningText,
    tool,
    displayOnly,
    interactive,
    plan,
    skill,
    workflowBuilderVersion,
    chatAgentBuilderVersion
  } = message;

  if (event === SseResponseEventEnum.skillCall && skill) {
    const alreadyExists = values.some(
      (v) => v.id === responseValueId && v.skills?.some((s) => s.skillMdPath === skill.skillMdPath)
    );
    if (alreadyExists) return values;

    const skillId = skill.id || responseValueId || getNanoid(10);
    const val: AIChatItemValueItemType = {
      id: responseValueId,
      skills: [
        {
          id: skillId,
          skillName: skill.skillName,
          skillAvatar: skill.skillAvatar || '',
          description: skill.description,
          skillMdPath: skill.skillMdPath
        }
      ]
    };
    return [...values, val];
  }

  if (event === SseResponseEventEnum.answer || event === SseResponseEventEnum.fastAnswer) {
    const answerUpdateIndex = (() => {
      if (responseValueId) {
        return values.findIndex((item) => item.id === responseValueId);
      }

      const latestIndex = values.length - 1;
      const latestValue = values[latestIndex];

      // reason 流只能续写“纯 reasoning”占位；否则说明上一段回答已成型，需要新起一段。
      if (
        reasoningText &&
        latestValue?.reasoning &&
        !latestValue.text?.content &&
        !getChatValueTools(latestValue).length &&
        !latestValue.skills?.length &&
        !latestValue.interactive &&
        !latestValue.plan &&
        !latestValue.agentPlanUpdate &&
        !latestValue.agentAsk &&
        !latestValue.contextCheckpoint
      ) {
        return latestIndex;
      }

      if (text) return latestIndex;

      return -1;
    })();
    const answerUpdateValue: AIChatItemValueItemType | undefined =
      answerUpdateIndex >= 0 ? cloneDeep(values[answerUpdateIndex]) : undefined;
    const replaceUpdateValue = (nextValue: AIChatItemValueItemType) => [
      ...values.slice(0, answerUpdateIndex),
      nextValue,
      ...values.slice(answerUpdateIndex + 1)
    ];

    if (reasoningText) {
      if (answerUpdateValue?.reasoning) {
        answerUpdateValue.reasoning.content += reasoningText;
        return replaceUpdateValue(answerUpdateValue);
      } else if (answerUpdateValue?.text && !answerUpdateValue.text.content) {
        answerUpdateValue.reasoning = {
          content: reasoningText
        };
        return replaceUpdateValue(answerUpdateValue);
      } else {
        const val: AIChatItemValueItemType = {
          id: responseValueId,
          reasoning: {
            content: reasoningText
          }
        };
        return [...values, val];
      }
    }
    if (text) {
      if (answerUpdateValue?.text) {
        answerUpdateValue.text.content += text;
        return replaceUpdateValue(answerUpdateValue);
      } else if (answerUpdateValue?.reasoning) {
        answerUpdateValue.text = {
          content: text
        };
        return replaceUpdateValue(answerUpdateValue);
      } else {
        const newValue: AIChatItemValueItemType = {
          id: responseValueId,
          text: {
            content: text
          }
        };
        return values.concat(newValue);
      }
    }
    return values;
  }

  if (event === SseResponseEventEnum.toolCall && tool) {
    // 交互恢复会重推同一 tool.id 的 toolCall；原位更新并清空暂停态占位 response，避免重复卡片与 React key 冲突。
    if (values.some((value) => value.tools?.some((currentTool) => currentTool.id === tool.id))) {
      return values.map((value) => {
        if (!value.tools?.some((currentTool) => currentTool.id === tool.id)) return value;
        return {
          ...value,
          tools: value.tools.map((currentTool) =>
            currentTool.id === tool.id
              ? {
                  ...currentTool,
                  ...tool,
                  toolName: tool.toolName || currentTool.toolName,
                  toolAvatar: tool.toolAvatar || currentTool.toolAvatar,
                  functionName: tool.functionName || currentTool.functionName,
                  params: tool.params || currentTool.params,
                  response: tool.response,
                  subAgentRef: tool.subAgentRef ?? currentTool.subAgentRef
                }
              : currentTool
          )
        };
      });
    }
    const val: AIChatItemValueItemType = {
      id: responseValueId || tool.id,
      tools: [tool],
      ...(displayOnly ? { displayOnly: true } : {})
    };
    return [...values, val];
  }

  if (
    (event === SseResponseEventEnum.toolParams || event === SseResponseEventEnum.toolResponse) &&
    tool
  ) {
    const field = event === SseResponseEventEnum.toolParams ? 'params' : 'response';
    const delta = tool[field];
    const hasSubAgentRef = event === SseResponseEventEnum.toolResponse && Boolean(tool.subAgentRef);
    if ((typeof delta !== 'string' || (field === 'params' && !delta)) && !hasSubAgentRef) {
      return values;
    }
    if (!values.some((value) => value.tools?.some((currentTool) => currentTool.id === tool.id))) {
      return values;
    }

    // 仅按工具 ID 合并；孤立增量不能落到最后一个正文或尚为空的新 AI 占位上。
    return values.map((value) => {
      if (!value.tools?.some((currentTool) => currentTool.id === tool.id)) return value;

      return {
        ...value,
        tools: value.tools.map((currentTool) =>
          currentTool.id === tool.id
            ? {
                ...currentTool,
                ...(typeof delta === 'string'
                  ? { [field]: `${currentTool[field] || ''}${delta}` }
                  : {}),
                ...(hasSubAgentRef ? { subAgentRef: tool.subAgentRef } : {})
              }
            : currentTool
        )
      };
    });
  }

  if (event === SseResponseEventEnum.plan && plan) {
    const planIndex = values.findIndex(
      (value) =>
        !value.displayOnly &&
        (plan.planId
          ? value.plan?.planId === plan.planId
          : Boolean(responseValueId) && value.id === responseValueId && !value.plan?.planId)
    );
    const nextPlanValue: AIChatItemValueItemType = {
      id: responseValueId || plan.planId,
      plan
    };

    if (planIndex >= 0) {
      return values.map((value, index) =>
        index === planIndex
          ? {
              ...value,
              ...nextPlanValue,
              id: responseValueId || value.id || plan.planId
            }
          : value
      );
    }

    return [...values, nextPlanValue];
  }

  if (event === SseResponseEventEnum.interactive && interactive) {
    const existingIndex = values.findIndex(
      (value) => value.interactive?.interruptId === interactive.interruptId
    );
    if (existingIndex >= 0) {
      const existingCard = parseClientInteractiveCard(values[existingIndex].interactive);
      // 绝不把已提交/已过期的卡片降级回 pending；允许 pending -> submitted/expired 原位刷新回执。
      if (existingCard && existingCard.status !== 'pending' && interactive.status === 'pending') {
        return values;
      }
      return values.map((value, index) =>
        index === existingIndex
          ? {
              ...value,
              interactive
            }
          : value
      );
    }

    if (
      !shouldAppendResumeInteractive({
        existingValues: values,
        incomingInteractive: interactive
      })
    ) {
      return values;
    }

    return values.concat({ interactive });
  }

  if (event === AuxiliaryGenerationEventEnum.chatAgentConfig && chatAgentBuilderVersion) {
    // 一轮内多次生成时展示最后一次成功配置，与最终落库的引用保持一致。
    return values
      .filter((value) => !value.chatAgentBuilderVersion)
      .concat({ chatAgentBuilderVersion });
  }

  if (event === SseResponseEventEnum.workflowBuilderVersion && workflowBuilderVersion) {
    return values.concat({ workflowBuilderVersion });
  }

  return values;
};
