import { Box, Flex } from '@chakra-ui/react';
import React from 'react';
import { useContextSelector } from 'use-context-selector';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import AIResponseBox from '../../../../components/AIResponseBox';
import ProcessingGroup from './ProcessingGroup';
import type { AIChatBubbleContentProps, IndexedAIChatValue } from './type';
import {
  hasAiAnswerContent,
  hasAiFoldableProcessingContent,
  hasAiInteractiveContent,
  hasAiProcessingContent,
  hasAiStandaloneProcessingContent,
  isWorkflowInteractiveOnlyValue
} from './utils';

/** 统一按正文与交互边界展示思考、工具调用和回答，回答及版本卡片始终在处理折叠之外。 */
const AIChatBubbleContent = (props: AIChatBubbleContentProps) => {
  const {
    chatValue,
    responseData,
    dataId,
    isLastChild,
    isChatting,
    allowedCitationIds,
    externalQuoteMap,
    mediaQuoteMap,
    onOpenCiteModal
  } = props;
  const showRunningStatus = useContextSelector(ChatItemContext, (v) => v.showRunningStatus);
  const showSkillReferences = useContextSelector(ChatItemContext, (v) => v.showSkillReferences);
  const visibility = { showRunningStatus, showSkillReferences };
  const contentBlocks: React.ReactNode[] = [];
  let processingGroup: IndexedAIChatValue[] = [];
  // 同条 AI 消息含多张 userInput 表单时，响应树无法在无 nodeId 下唯一归属单卡，关闭 responseData 兜底回填。
  const formFallbackResponseData =
    chatValue.filter((item) => item.interactive?.type === 'userInput').length > 1
      ? undefined
      : responseData;

  /** 在正文、交互或独立过程内容之前收束连续的思考和工具调用。 */
  const flushProcessingGroup = (isTrailing = false) => {
    if (processingGroup.length === 0) return;

    const group = processingGroup;
    processingGroup = [];
    const hasFinishedContent = group.some(
      ({ value }) => hasAiAnswerContent(value) || hasAiInteractiveContent(value)
    );
    const isProcessing = isChatting && isLastChild && !hasFinishedContent && isTrailing;

    contentBlocks.push(
      <ProcessingGroup
        key={`${dataId}-processing-${group[0].index}`}
        {...props}
        items={group}
        isProcessing={isProcessing}
      />
    );
  };

  chatValue.forEach((value, index) => {
    if (value.hideInUI) return;

    const hasProcessing = hasAiProcessingContent(value, visibility);
    const hasFoldableProcessing = hasAiFoldableProcessingContent(value, visibility);
    const hasStandaloneProcessing = hasAiStandaloneProcessingContent(value, visibility);
    const hasAnswer = hasAiAnswerContent(value);
    const hasInteractive = hasAiInteractiveContent(value);

    if (
      !hasProcessing &&
      !hasAnswer &&
      !hasInteractive &&
      !value.workflowBuilderVersion &&
      !value.chatAgentBuilderVersion
    )
      return;

    if (hasFoldableProcessing) {
      processingGroup.push({ value, index });
      if (!hasStandaloneProcessing && !hasAnswer && !hasInteractive) return;
    }

    flushProcessingGroup();
    contentBlocks.push(
      <Box key={`${dataId}-ai-${index}`}>
        <AIResponseBox
          chatItemDataId={dataId}
          value={value}
          responseData={formFallbackResponseData}
          isLastResponseValue={isLastChild && index === chatValue.length - 1}
          isLastChild={isLastChild}
          isChatting={isChatting}
          onOpenCiteModal={onOpenCiteModal}
          allowedCitationIds={allowedCitationIds}
          externalQuoteMap={externalQuoteMap}
          mediaQuoteMap={mediaQuoteMap}
          wrapProcessing={true}
          showFoldableProcessing={false}
          showStandaloneProcessing={hasStandaloneProcessing}
        />
      </Box>
    );
  });
  flushProcessingGroup(true);

  const isCompactInteractiveGroup =
    chatValue.length > 1 &&
    chatValue.every((value) => isWorkflowInteractiveOnlyValue(value, visibility));

  return (
    <Flex
      flexDirection={'column'}
      gap={isCompactInteractiveGroup ? 2 : 4}
      fontSize={'16px'}
      lineHeight={1.75}
    >
      {contentBlocks}
    </Flex>
  );
};

export default React.memo(AIChatBubbleContent);
