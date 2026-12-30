import { Box, useDisclosure } from '@chakra-ui/react';
import React from 'react';
import dynamic from 'next/dynamic';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { ExternalCiteQuoteData } from '@/components/Markdown/components/A';
import type { MediaCitationQuoteItem } from '@fastgpt/global/core/dataset/mediaCitation';
import type { OnOpenCiteModalProps } from '@/web/core/chat/context/chatItemContext';
import type { ChatSiteItemType } from '../../type';
import AIChatBubbleContent from './Content';
import AIChatBubbleActions from './Actions';
import type { ChatControllerProps } from '../ChatController';
import { useContextSelector } from 'use-context-selector';
import { ChatBoxContext } from '../../Provider';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import AIChatLoading from '../AIChatLoading';
import { hasAiProcessingContent, shouldShowNoOutputTip } from './utils';
import { useTranslation } from 'next-i18next';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { ChatBoxContentMaxWidth } from '../../constants';

const ResponseTags = dynamic(() => import('../ResponseTags'));
const WholeResponseModal = dynamic(() => import('../../../../components/WholeResponseModal'));

type AIChatBubbleProps = {
  chat: ChatSiteItemType;
  chatValue: AIChatItemValueItemType[];
  isPlanCard: boolean;
  isLastChild: boolean;
  isLastValueGroup: boolean;
  isChatting: boolean;
  hasError: boolean;
  hasValidContent: boolean;
  loadingText?: string;
  questionGuides: string[];
  enableSandbox: boolean;
  allowedCitationIds?: Set<string>;
  externalQuoteMap?: Map<string, ExternalCiteQuoteData>;
  mediaQuoteMap?: ReadonlyMap<string, MediaCitationQuoteItem>;
  onOpenCiteModal: (e?: OnOpenCiteModalProps) => void;
  chatControllerProps: ChatControllerProps;
  children?: React.ReactNode;
};

const AIChatBubble = ({
  chat,
  chatValue,
  isPlanCard,
  isLastChild,
  isLastValueGroup,
  isChatting,
  hasError,
  hasValidContent,
  loadingText,
  questionGuides,
  enableSandbox,
  allowedCitationIds,
  externalQuoteMap,
  mediaQuoteMap,
  onOpenCiteModal,
  chatControllerProps,
  children
}: AIChatBubbleProps) => {
  const { t } = useTranslation();
  const chatType = useContextSelector(ChatBoxContext, (v) => v.chatType);
  const boxBodyProps = useContextSelector(ChatBoxContext, (v) => v.boxBodyProps);
  const showWholeResponse = useContextSelector(ChatItemContext, (v) => v.showWholeResponse ?? true);
  const showRunningStatus = useContextSelector(ChatItemContext, (v) => v.showRunningStatus);
  const showSkillReferences = useContextSelector(ChatItemContext, (v) => v.showSkillReferences);
  const chatGenerateStatus = useContextSelector(
    ChatItemContext,
    (v) => v.chatBoxData.chatGenerateStatus
  );
  const {
    isOpen: isOpenWholeModal,
    onOpen: onOpenWholeModal,
    onClose: onCloseWholeModal
  } = useDisclosure();
  const showFooterActions = isLastValueGroup && (!isLastChild || !isChatting);
  const canShowWholeResponse = chatType !== 'share' && showWholeResponse;
  const showLoading = isLastChild && isLastValueGroup && isChatting;
  const hasProcessingContent = chatValue.some((item) =>
    hasAiProcessingContent(item, { showRunningStatus, showSkillReferences })
  );
  const isCurrentChatGenerateStatusReady = chatGenerateStatus !== undefined;
  const isCurrentChatGenerating = chatGenerateStatus === ChatGenerateStatusEnum.generating;
  const shouldWaitCurrentChatStatus =
    isLastChild &&
    isLastValueGroup &&
    (!isCurrentChatGenerateStatusReady || isCurrentChatGenerating);
  const showLoadingPlaceholder =
    shouldWaitCurrentChatStatus && !isChatting && !hasError && !hasValidContent;
  const showNoOutputTip = shouldShowNoOutputTip({
    obj: chat.obj,
    status: chat.status,
    isLastValueGroup,
    isLastChild,
    isChatting,
    shouldWaitCurrentChatStatus,
    hasError,
    hasValidContent
  });
  const placeholderText = showLoadingPlaceholder
    ? t('chat:chat_loading_content')
    : showNoOutputTip
      ? t('chat:no_output_content')
      : '';

  return (
    <Box position={'relative'} w={'100%'} maxW={'100%'}>
      <Box
        w={'100%'}
        maxW={boxBodyProps?.maxW ?? ChatBoxContentMaxWidth}
        color={'myGray.900'}
        textAlign={'left'}
        minW={isPlanCard ? ['100%', '50%'] : undefined}
      >
        <AIChatBubbleContent
          chatValue={chatValue}
          responseData={chat.responseData}
          dataId={chat.dataId}
          isLastChild={isLastChild && isLastValueGroup}
          isChatting={isChatting}
          allowedCitationIds={allowedCitationIds}
          externalQuoteMap={externalQuoteMap}
          mediaQuoteMap={mediaQuoteMap}
          onOpenCiteModal={onOpenCiteModal}
        />
        {placeholderText && (
          <Box
            mt={hasProcessingContent ? 4 : 0}
            fontSize="14px"
            lineHeight="20px"
            color="myGray.500"
          >
            {placeholderText}
          </Box>
        )}
        {isLastValueGroup && (
          <ResponseTags
            showTags={!isLastChild || !isChatting}
            historyItem={chat}
            onOpenCiteModal={onOpenCiteModal}
            showFooterMeta={false}
          />
        )}
        {children}
        {showLoading && (
          <Box mt={3}>
            <AIChatLoading text={loadingText} />
          </Box>
        )}
      </Box>
      {showFooterActions && (
        <AIChatBubbleActions
          chatControllerProps={chatControllerProps}
          historyItem={chat}
          questionGuides={isLastChild ? questionGuides : []}
          showWholeResponse={canShowWholeResponse}
          enableSandbox={enableSandbox}
          onOpenWholeModal={onOpenWholeModal}
          durationSeconds={chat.durationSeconds || 0}
          responseData={chat.responseData}
        />
      )}
      {isOpenWholeModal && <WholeResponseModal dataId={chat.dataId} onClose={onCloseWholeModal} />}
    </Box>
  );
};

export default React.memo(AIChatBubble);
