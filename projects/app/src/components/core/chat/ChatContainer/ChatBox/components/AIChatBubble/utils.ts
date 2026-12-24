import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';

export type AiContentVisibilityOptions = {
  showRunningStatus?: boolean;
  showSkillReferences?: boolean;
};

/** 兼容单工具 `value.tool` 与多工具 `value.tools` 形态，统一返回工具列表。 */
export const getChatValueTools = (value: AIChatItemValueItemType) =>
  value.tools ?? (value.tool ? [value.tool] : []);

/** 按运行状态开关与工具自身 `hideInUI` 返回当前界面可见的工具列表（`AIResponseBox` 与折叠判定共用）。 */
export const getVisibleChatValueTools = (
  value: AIChatItemValueItemType,
  options?: Pick<AiContentVisibilityOptions, 'showRunningStatus'>
) => {
  if (options?.showRunningStatus === false) return [];
  return getChatValueTools(value).filter((tool) => !tool.hideInUI);
};

export const hasAiAnswerContent = (item: AIChatItemValueItemType) =>
  !item.hideInUI && Boolean(item.text?.content?.trim());

export const hasAiInteractiveContent = (item: AIChatItemValueItemType) => Boolean(item.interactive);

export const hasAiFoldableProcessingContent = (
  item: AIChatItemValueItemType,
  options?: Pick<AiContentVisibilityOptions, 'showRunningStatus'>
) => {
  if (item.hideInUI) return false;

  return Boolean(
    (item.reasoning?.content && !item.hideReason) ||
    getVisibleChatValueTools(item, options).length > 0
  );
};

export const hasAiStandaloneProcessingContent = (
  item: AIChatItemValueItemType,
  options?: AiContentVisibilityOptions
) => {
  if (item.hideInUI) return false;

  const showSkills = options?.showRunningStatus !== false && options?.showSkillReferences !== false;
  return Boolean((showSkills && item.skills?.length) || item.plan);
};

export const hasAiProcessingContent = (
  item: AIChatItemValueItemType,
  options?: AiContentVisibilityOptions
) =>
  hasAiFoldableProcessingContent(item, options) || hasAiStandaloneProcessingContent(item, options);

export const isWorkflowInteractiveOnlyValue = (
  item: AIChatItemValueItemType,
  options?: AiContentVisibilityOptions
) =>
  !item.hideInUI &&
  (item.interactive?.type === 'userInput' || item.interactive?.type === 'userSelect') &&
  !hasAiAnswerContent(item) &&
  !hasAiProcessingContent(item, options);

/**
 * 按正文与交互边界将一条 AI 记录分成气泡，连续的思考与工具调用跟随后续正文展示。
 * 连续的纯工作流交互节点（`userInput` / `userSelect`）合并为同一组以便以紧凑间距排列；
 * 返回值始终至少包含一个组，当前交互恢复生成时保留空响应占位。
 */
export const groupAIChatResponseValues = ({
  chatValue,
  isLastChild,
  isChatting,
  showRunningStatus = true,
  showSkillReferences = true
}: {
  chatValue: AIChatItemValueItemType[];
  isLastChild: boolean;
  isChatting: boolean;
} & AiContentVisibilityOptions) => {
  const visibility = { showRunningStatus, showSkillReferences };
  const filterList = chatValue
    .filter((item) => !shouldFilterAiValue(item, visibility))
    .map((value) =>
      value.tools?.some((tool) => tool.hideInUI)
        ? { ...value, tools: value.tools.filter((tool) => !tool.hideInUI) }
        : value
    );

  const groupedValues: AIChatItemValueItemType[][] = [];
  let currentGroup: AIChatItemValueItemType[] = [];
  filterList.forEach((value) => {
    if (value.interactive) {
      if (currentGroup.length > 0) {
        groupedValues.push(currentGroup);
        currentGroup = [];
      }

      const prevGroup = groupedValues[groupedValues.length - 1];
      if (
        isWorkflowInteractiveOnlyValue(value, visibility) &&
        prevGroup &&
        prevGroup.length > 0 &&
        prevGroup.every((item) => isWorkflowInteractiveOnlyValue(item, visibility))
      ) {
        prevGroup.push(value);
      } else {
        groupedValues.push([value]);
      }
      return;
    }

    currentGroup.push(value);
    if (hasAiAnswerContent(value)) {
      groupedValues.push(currentGroup);
      currentGroup = [];
    }
  });

  if (currentGroup.length > 0) groupedValues.push(currentGroup);

  const lastGroup = groupedValues[groupedValues.length - 1];
  if (isLastChild && (isChatting || groupedValues.length === 0)) {
    if (lastGroup?.[lastGroup.length - 1]?.interactive || groupedValues.length === 0) {
      groupedValues.push([{ text: { content: '' } }]);
    }
  } else if (groupedValues.length === 0) {
    groupedValues.push([{ text: { content: '' } }]);
  }

  return groupedValues;
};

export const shouldFilterAiValue = (
  item: AIChatItemValueItemType,
  options?: AiContentVisibilityOptions
) => {
  if (item.hideInUI) return !item.interactive;
  if (item.text?.content?.trim() || (item.reasoning?.content?.trim() && !item.hideReason)) {
    return false;
  }
  if (
    getVisibleChatValueTools(item, options).length > 0 ||
    hasAiStandaloneProcessingContent(item, options) ||
    item.interactive ||
    item.workflowBuilderVersion ||
    item.chatAgentBuilderVersion
  ) {
    return false;
  }
  // 仅有被当前视图开关隐藏的 tools/skills 时同样滤除，避免生成空气泡或误判为有输出内容。
  if (getChatValueTools(item).length > 0 || item.skills?.length) {
    return true;
  }
  if (!item.text && !item.reasoning) return false;

  return !(item.agentPlanUpdate || item.agentAsk || item.contextCheckpoint);
};

/**
 * 判断 AI 气泡是否需要展示“应用无输出内容”兜底提示。
 *
 * `isChatting` 是 ChatBox 级别的全局状态，历史消息在下一轮生成时也会收到 true。
 * 因此只能在当前气泡自身是最后一条且正在生成时隐藏提示，避免历史空输出提示被后续发送误隐藏。
 */
export const shouldShowNoOutputTip = ({
  obj,
  status,
  isLastValueGroup,
  isLastChild,
  isChatting,
  shouldWaitCurrentChatStatus,
  hasError,
  hasValidContent
}: {
  obj: `${ChatRoleEnum}`;
  status: `${ChatStatusEnum}`;
  isLastValueGroup: boolean;
  isLastChild: boolean;
  isChatting: boolean;
  shouldWaitCurrentChatStatus: boolean;
  hasError: boolean;
  hasValidContent: boolean;
}) =>
  obj === ChatRoleEnum.AI &&
  status === ChatStatusEnum.finish &&
  isLastValueGroup &&
  !(isLastChild && isChatting) &&
  !shouldWaitCurrentChatStatus &&
  !hasError &&
  !hasValidContent;
