import { Box, Flex } from '@chakra-ui/react';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import React, { useCallback } from 'react';
import { useContextSelector } from 'use-context-selector';
import type { MediaCitationQuoteItem } from '@fastgpt/global/core/dataset/mediaCitation';
import {
  ChatItemContext,
  type OnOpenCiteModalProps
} from '@/web/core/chat/context/chatItemContext';
import InteractivePendingPill from './InteractivePendingPill';
import RenderPaymentPauseInteractive from './RenderPaymentPauseInteractive';
import RenderPlan from './RenderPlan';
import RenderChatAgentBuilderVersion from './RenderChatAgentBuilderVersion';
import RenderProcessingCollapse from './RenderProcessingCollapse';
import type { ProcessingPreviewTarget } from './RenderProcessingPreview';
import RenderReasoningContent from './RenderReasoningContent';
import RenderSkill from './RenderSkill';
import RenderText from './RenderText';
import RenderTool from './RenderTool';
import type { RenderSubAgentValuesFn } from './SubAgentTracePanel';
import RenderUserFormInteractive from './RenderUserFormInteractive';
import RenderUserSelectInteractive from './RenderUserSelectInteractive';
import RenderWorkflowBuilderVersion from './WorkflowBuilder/RenderWorkflowBuilderVersion';
import RenderWorkflowBuilderPreview from './WorkflowBuilder/RenderWorkflowBuilderPreview';
import { useChatInstanceActions } from '../../ChatContainer/context/chatInstanceActionsContext';
import { QuickReplyContext } from '../../ChatContainer/context/quickReplyContext';
import { useMemoizedFn } from 'ahooks';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import {
  findAllActivePendingInteractives,
  isBubbleInteractivePillCard,
  isPendingInteractiveCard,
  parseClientInteractiveCard
} from '../../ChatContainer/ChatBox/utils/interactiveCard';
import { getVisibleChatValueTools } from '../../ChatContainer/ChatBox/components/AIChatBubble/utils';

const EMPTY_CITATION_IDS = new Set<string>();

/** 在聊天边界绑定所属实例的操作，再以文本回调传入通用 Markdown 渲染器。 */
const AIResponseBox = ({
  chatItemDataId,
  value,
  responseData,
  isLastResponseValue,
  isLastChild,
  isChatting,
  onOpenCiteModal,
  allowedCitationIds,
  mediaQuoteMap,
  wrapProcessing = true,
  showProcessing = true,
  showFoldableProcessing: showFoldableProcessingProp = true,
  showStandaloneProcessing: showStandaloneProcessingProp = true,
  showAnswer = true,
  showInteractive = true,
  showWorkflowBuilderVersion = true,
  defaultExpandProcessing = true,
  defaultExpandedProcessingTarget,
  nested = false,
  toolPathKeyPrefix
}: {
  chatItemDataId: string;
  value: AIChatItemValueItemType;
  responseData?: ChatHistoryItemResType[];
  isLastResponseValue: boolean;
  isLastChild: boolean;
  isChatting: boolean;
  onOpenCiteModal?: (e?: OnOpenCiteModalProps) => void;
  allowedCitationIds?: Set<string>;
  mediaQuoteMap?: ReadonlyMap<string, MediaCitationQuoteItem>;
  wrapProcessing?: boolean;
  showProcessing?: boolean;
  showFoldableProcessing?: boolean;
  showStandaloneProcessing?: boolean;
  showAnswer?: boolean;
  showInteractive?: boolean;
  showWorkflowBuilderVersion?: boolean;
  defaultExpandProcessing?: boolean;
  defaultExpandedProcessingTarget?: ProcessingPreviewTarget;
  /** 嵌套渲染在子 Agent 轨迹面板中时启用：关闭根交互、提问快捷键、自动 HTML 预览和根引用弹窗。 */
  nested?: boolean;
  /** 当前层级之前的工具调用路径键（以 `/` 拼接），使用原始字符串以保持 `React.memo(RenderTool)` 有效。 */
  toolPathKeyPrefix?: string;
}) => {
  const showRunningStatus = useContextSelector(ChatItemContext, (v) => v.showRunningStatus);
  const showSkillReferences = useContextSelector(ChatItemContext, (v) => v.showSkillReferences);
  const effectiveShowInteractive = showInteractive && !nested;
  const interactive =
    effectiveShowInteractive && 'interactive' in value && value.interactive
      ? parseClientInteractiveCard(value.interactive)
      : undefined;
  // 展示专用内容可能跟在交互后面，待确认状态与 priority=0 欠费接管均与底部交互区共用同一份派生源；非 pending 直接短路。
  const pendingInterruptVisibility = useContextSelector(ChatRecordContext, (v) => {
    if (!interactive || !isPendingInteractiveCard(interactive)) return 'inactive' as const;
    const sameRecordActive = findAllActivePendingInteractives(v.chatRecords).filter(
      (item) => (item.chatItemDataId ?? '') === chatItemDataId
    );
    if (sameRecordActive.some((item) => item.card.interruptId === interactive.interruptId)) {
      return 'active' as const;
    }
    if (
      interactive.type !== 'paymentPause' &&
      sameRecordActive.some((item) => item.card.type === 'paymentPause')
    ) {
      return 'superseded' as const;
    }
    return 'inactive' as const;
  });
  const isActivePendingInterrupt = pendingInterruptVisibility === 'active';
  const { sendMessage, fillInput, focusInterrupt } = useChatInstanceActions();
  const onSendQuestion = useMemoizedFn((text: string) => sendMessage({ text }));
  const onEditQuestion = useMemoizedFn((text: string) => fillInput({ text }));
  const enableQuickReplies = useContextSelector(QuickReplyContext, (v) => v.enableQuickReplies);
  const onQuickReplyClick = useContextSelector(QuickReplyContext, (v) => v.onQuickReplyClick);
  const markdownActions = nested
    ? {}
    : {
        onSendQuestion,
        onEditQuestion,
        onQuickReplyClick: enableQuickReplies ? onQuickReplyClick : undefined
      };
  const renderSubValues = useCallback<RenderSubAgentValuesFn>(
    (subValues, subIsChatting, subToolPathKey) => (
      <Flex flexDirection={'column'} gap={2}>
        {subValues.map((subVal, idx) => (
          <AIResponseBox
            key={subVal.id || `${chatItemDataId}-sub-${idx}`}
            chatItemDataId={chatItemDataId}
            value={subVal}
            isLastResponseValue={idx === subValues.length - 1}
            isLastChild={false}
            isChatting={subIsChatting}
            wrapProcessing={false}
            nested
            toolPathKeyPrefix={subToolPathKey}
          />
        ))}
      </Flex>
    ),
    [chatItemDataId]
  );
  const visibleTools = getVisibleChatValueTools(value, { showRunningStatus });
  const tools = visibleTools.length > 0 ? visibleTools : undefined;
  const disableStreamingInteraction = isChatting && isLastChild;
  const skills = value.skills;
  const reasoningContent = value.reasoning?.content || '';
  const textContent = value.text?.content || '';

  if (value.hideInUI && !value.interactive) return null;

  const responseBlocks: React.ReactNode[] = [];
  const foldableProcessingBlocks: React.ReactNode[] = [];
  const standaloneProcessingBlocks: React.ReactNode[] = [];

  const showFoldableProcessing = !value.hideInUI && showProcessing && showFoldableProcessingProp;
  const showStandaloneProcessing =
    !value.hideInUI && showProcessing && showStandaloneProcessingProp;

  if (showFoldableProcessing && reasoningContent && !value.hideReason) {
    foldableProcessingBlocks.push(
      <RenderReasoningContent
        {...markdownActions}
        key="reasoning"
        isChatting={isChatting}
        isLastResponseValue={isLastResponseValue && !textContent && !tools}
        content={reasoningContent}
        isDisabled={disableStreamingInteraction}
        defaultExpanded={
          defaultExpandedProcessingTarget?.type === 'reasoning' ||
          (defaultExpandProcessing && isLastResponseValue && !textContent && !tools)
        }
      />
    );
  }

  if (showFoldableProcessing && tools) {
    foldableProcessingBlocks.push(
      <Box key="tools">
        {tools.map((tool) => (
          <Box key={tool.id} _notLast={{ mb: 2 }}>
            <RenderTool
              showAnimation={isChatting}
              tool={tool}
              toolPathKey={toolPathKeyPrefix ? `${toolPathKeyPrefix}/${tool.id}` : tool.id}
              renderSubValues={renderSubValues}
              defaultExpanded={
                defaultExpandedProcessingTarget?.type === 'tool' &&
                defaultExpandedProcessingTarget.toolId === tool.id
              }
            />
          </Box>
        ))}
      </Box>
    );
  }

  if (showStandaloneProcessing && skills && showSkillReferences && showRunningStatus) {
    standaloneProcessingBlocks.push(
      <Box key="skills">
        {skills.map((skill) => (
          <Box key={skill.id} _notLast={{ mb: 2 }}>
            <RenderSkill skill={skill} />
          </Box>
        ))}
      </Box>
    );
  }

  if (showStandaloneProcessing && 'plan' in value && value.plan) {
    standaloneProcessingBlocks.push(<RenderPlan key="plan" plan={value.plan} />);
  }

  if (foldableProcessingBlocks.length > 0) {
    if (wrapProcessing) {
      responseBlocks.push(
        <RenderProcessingCollapse
          key="processing"
          isProcessing={isChatting && isLastResponseValue && !textContent && !value.interactive}
        >
          {foldableProcessingBlocks}
        </RenderProcessingCollapse>
      );
    } else {
      responseBlocks.push(...foldableProcessingBlocks);
    }
  }

  responseBlocks.push(...standaloneProcessingBlocks);

  if (!value.hideInUI && showAnswer && value.text && textContent) {
    responseBlocks.push(
      <RenderText
        {...markdownActions}
        key="text"
        chatItemDataId={chatItemDataId}
        showAnimation={isChatting && isLastResponseValue}
        text={textContent}
        onOpenCiteModal={nested ? undefined : onOpenCiteModal}
        allowedCitationIds={nested ? EMPTY_CITATION_IDS : allowedCitationIds}
        mediaQuoteMap={nested ? undefined : mediaQuoteMap}
        isDisabled={disableStreamingInteraction}
        autoPreviewHtmlCodeBlock={!nested}
      />
    );
  }

  if (interactive && pendingInterruptVisibility !== 'superseded') {
    if (isPendingInteractiveCard(interactive) && isBubbleInteractivePillCard(interactive)) {
      responseBlocks.push(
        <InteractivePendingPill
          key="interactive"
          interactive={interactive}
          onFocus={
            isActivePendingInterrupt && focusInterrupt
              ? () => focusInterrupt(interactive.interruptId)
              : undefined
          }
        />
      );
    } else if (interactive.type === 'userSelect') {
      responseBlocks.push(
        <RenderUserSelectInteractive key="interactive" interactive={interactive} />
      );
    } else if (interactive.type === 'userInput') {
      responseBlocks.push(
        <RenderUserFormInteractive
          key="interactive"
          interactive={interactive}
          responseData={responseData}
        />
      );
    } else if (interactive.type === 'paymentPause') {
      responseBlocks.push(
        <RenderPaymentPauseInteractive key="interactive" interactive={interactive} />
      );
    } else if (interactive.type === 'workflowBuilderPreview') {
      responseBlocks.push(
        <RenderWorkflowBuilderPreview
          key="interactive"
          interactive={interactive}
          isPending={!isChatting && isActivePendingInterrupt}
        />
      );
    }
  }

  if (!value.hideInUI && !nested && value.chatAgentBuilderVersion) {
    responseBlocks.push(
      <RenderChatAgentBuilderVersion
        key={`chatAgentBuilderVersion-${value.chatAgentBuilderVersion.s3Key}`}
        version={value.chatAgentBuilderVersion}
        responseChatItemId={chatItemDataId}
        isChatting={disableStreamingInteraction}
      />
    );
  }

  if (!value.hideInUI && !nested && showWorkflowBuilderVersion && value.workflowBuilderVersion) {
    responseBlocks.push(
      <RenderWorkflowBuilderVersion
        key={`workflowBuilderVersion-${value.workflowBuilderVersion.checksum}-${value.workflowBuilderVersion.s3Key ?? 'ready'}-${value.workflowBuilderVersion.expiresAt ?? ''}`}
        version={value.workflowBuilderVersion}
        responseChatItemId={chatItemDataId}
      />
    );
  }

  if (responseBlocks.length === 1) {
    return responseBlocks[0];
  }

  if (responseBlocks.length > 1) {
    return (
      <Flex flexDirection={'column'} gap={2}>
        {responseBlocks}
      </Flex>
    );
  }

  return null;
};

export default React.memo(AIResponseBox);
