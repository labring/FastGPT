import React, { useMemo, useState, useCallback, useRef } from 'react';
import { Flex, Box, IconButton } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { HUMAN_ICON } from '@fastgpt/global/common/system/constants';
import { getInitChatInfo } from '@/web/core/chat/api';
import { getFeedbackRecordIds } from '@/web/core/chat/feedback/api';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';

import dynamic from 'next/dynamic';
import LightRowTabs from '@fastgpt/web/components/common/Tabs/LightRowTabs';
import { PluginRunBoxTabEnum } from '@/components/core/chat/ChatContainer/PluginRunBox/constants';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { ChatSourceTypeEnum, GetChatTypeEnum } from '@fastgpt/global/core/chat/constants';
import ChatItemContextProvider, { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import ChatRecordContextProvider, {
  ChatRecordContext
} from '@/web/core/chat/context/chatRecordContext';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useContextSelector } from 'use-context-selector';
import ChatQuoteList from '@/pageComponents/chat/ChatQuoteList';
import { ChatTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';
import { DetailLogsModalFeedbackTypeFilter } from './FeedbackTypeFilter';
import { useSandboxEditor, useSandboxStatus } from '@/pageComponents/chat/SandboxEditor/hook';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { getAppChatSourceKey } from '@/web/core/chat/utils';
import type { GetPaginationRecordsBodyType } from '@fastgpt/global/openapi/core/chat/record/api';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type { ChatFeedbackChange } from '@/components/core/chat/ChatContainer/context/chatFeedbackContext';
import type { GetFeedbackRecordIdsBodyType } from '@fastgpt/global/openapi/core/chat/feedback/api';

const PluginRunBox = dynamic(() => import('@/components/core/chat/ChatContainer/PluginRunBox'));
const ChatBox = dynamic(() => import('@/components/core/chat/ChatContainer/ChatBox'));

export type DetailLogChange =
  | Exclude<ChatFeedbackChange, { type: 'read' }>
  | { type: 'unread'; hasUnread: boolean };

type Props = {
  appId: string;
  chatId: string;
  feedbackUserName?: string;
  unreadFeedbackType?: GetFeedbackRecordIdsBodyType['feedbackType'];
  onLogChange: (change: DetailLogChange) => void;
  onClose: () => void;
};

const DetailLogsModal = ({
  appId,
  chatId,
  feedbackUserName,
  unreadFeedbackType,
  onLogChange,
  onClose,

  feedbackRecordId,
  handleRecordChange
}: Props & {
  feedbackRecordId: string | undefined;
  handleRecordChange: (recordId: string | undefined) => void;
}) => {
  const { t } = useTranslation();
  const { isPc } = useSystem();

  const [readChanges, setReadChanges] = useState(() => new Map<string, boolean>());
  const unreadIdsRef = useRef<Set<string>>();
  const [feedbackType, setFeedbackType] = useState<'all' | 'has_feedback' | 'good' | 'bad'>('all');
  const [unreadOnly, setUnreadOnly] = useState<boolean>(false);

  const resetVariables = useContextSelector(ChatItemContext, (v) => v.resetVariables);
  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const pluginRunTab = useContextSelector(ChatItemContext, (v) => v.pluginRunTab);
  const setPluginRunTab = useContextSelector(ChatItemContext, (v) => v.setPluginRunTab);
  const datasetCiteData = useContextSelector(ChatItemContext, (v) => v.datasetCiteData);
  const setCiteModalData = useContextSelector(ChatItemContext, (v) => v.setCiteModalData);

  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);

  const { data: chat } = useRequest(
    async () => {
      // 消息详情分批加载，打开时取得筛选所需的完整未读 ID。
      const target = { appId, chatId };
      const [res, unread] = await Promise.all([
        getInitChatInfo({ ...target, loadCustomFeedbacks: true }),
        unreadFeedbackType &&
          getFeedbackRecordIds({ ...target, feedbackType: unreadFeedbackType, unreadOnly: true })
      ]);
      res.userAvatar = HUMAN_ICON;

      setChatBoxData({
        ...res,
        appId,
        sourceKey: getAppChatSourceKey(appId)
      });
      resetVariables({
        variables: res.variables,
        variableList: res.app?.chatConfig?.variables
      });

      unreadIdsRef.current = unread ? new Set(unread.dataIds) : undefined;
      return res;
    },
    {
      manual: false,
      refreshDeps: [chatId],
      onError() {
        onClose();
      }
    }
  );

  const onFeedbackSaved = (change: ChatFeedbackChange) => {
    if (change.type !== 'read') return onLogChange(change);

    const { record, isRead } = change;
    setReadChanges((previous) => new Map(previous).set(record.dataId, isRead));
    const unreadIds = unreadIdsRef.current;
    if (!unreadIds) return;

    const good = unreadFeedbackType !== 'bad' && record.userGoodFeedback !== undefined;
    const bad = unreadFeedbackType !== 'good' && record.userBadFeedback !== undefined;
    if (isRead) unreadIds.delete(record.dataId);
    else if (good || bad) unreadIds.add(record.dataId);
    onLogChange({ type: 'unread', hasUnread: unreadIds.size > 0 });
  };

  const title = chat?.title || '';

  const isPlugin = chat?.app.type === AppTypeEnum.workflowTool;

  // Sandbox: Status Hook 负责网络同步，UI Hook 负责弹窗渲染
  const { SandboxEntryIcon } = useSandboxStatus({ appId, chatId });
  const { SandboxEditorModal, onOpenSandboxModal } = useSandboxEditor({ appId, chatId });

  return (
    <>
      <MyBox
        display={'flex'}
        flexDirection={'column'}
        zIndex={1000}
        position={['fixed', 'absolute']}
        top={0}
        right={0}
        h={'100%'}
        w={'100%'}
        maxW={datasetCiteData ? ['100%', '1080px'] : ['100%', '600px']}
        bg={'white'}
        boxShadow={'0px 8px 24px rgba(19, 51, 107, 0.12), 0px 0px 1px rgba(19, 51, 107, 0.08)'}
        borderRadius={'8px'}
        overflow={'hidden'}
        transition={'.2s ease'}
      >
        {/* Header */}
        {isPlugin ? (
          <Flex
            alignItems={'flex-start'}
            justifyContent={'space-between'}
            px={3}
            pt={3}
            bg={'myGray.25'}
            borderBottom={'base'}
          >
            <LightRowTabs<PluginRunBoxTabEnum>
              list={[
                { label: t('common:Input'), value: PluginRunBoxTabEnum.input },
                ...(chatRecords.length > 0
                  ? [
                      { label: t('common:Output'), value: PluginRunBoxTabEnum.output },
                      { label: t('common:all_result'), value: PluginRunBoxTabEnum.detail }
                    ]
                  : [])
              ]}
              value={pluginRunTab}
              onChange={setPluginRunTab}
              inlineStyles={{ px: 0.5, pb: 2 }}
              gap={5}
              py={0}
              fontSize={'sm'}
            />

            <MyTooltip label={t('common:Close')}>
              <IconButton
                size={'smSquare'}
                icon={<MyIcon name={'common/closeLight'} w={'20px'} />}
                variant={'ghost'}
                bg={'transparent'}
                borderRadius={'md'}
                _hover={{ bg: 'myGray.05' }}
                aria-label={t('common:Close')}
                onClick={onClose}
              />
            </MyTooltip>
          </Flex>
        ) : (
          <Flex alignItems={'center'} gap={2} px={[4, 5]} h={['48px', '56px']} color={'myGray.900'}>
            {isPc ? (
              <Box
                flex={'1 1 0'}
                minW={0}
                className="textEllipsis"
                fontSize={'16px'}
                fontWeight={500}
                lineHeight={'24px'}
              >
                {title}
              </Box>
            ) : (
              <Flex px={3} alignItems={'center'} flex={'1 1 0'} w={0} justifyContent={'center'}>
                <Box ml={1} className="textEllipsis">
                  {title}
                </Box>
              </Flex>
            )}

            <SandboxEntryIcon size={'smSquare'} onOpen={onOpenSandboxModal} />
            <MyTooltip label={t('common:Close')}>
              <IconButton
                size={'smSquare'}
                icon={<MyIcon name={'common/closeLight'} w={'20px'} />}
                variant={'ghost'}
                bg={'transparent'}
                borderRadius={'md'}
                _hover={{ bg: 'myGray.05' }}
                aria-label={t('common:Close')}
                onClick={onClose}
              />
            </MyTooltip>
          </Flex>
        )}

        {/* Chat container */}
        <Flex flex={'1 0 0'} h={0} flexDirection={'column'}>
          <Flex flex={'1 0 0'} h={0}>
            <Box flex={'1 0 0'} h={'100%'} minH={0} overflow={isPlugin ? 'hidden' : 'auto'}>
              {isPlugin ? (
                <Box
                  px={5}
                  py={2}
                  h={'100%'}
                  minH={0}
                  minW={0}
                  overflowY={'auto'}
                  display={'flex'}
                  flexDirection={'column'}
                >
                  <PluginRunBox appId={appId} chatId={chatId} />
                </Box>
              ) : chat ? (
                <ChatBox
                  isReady
                  sourceTarget={{ sourceType: ChatSourceTypeEnum.app, sourceId: appId }}
                  chatId={chatId}
                  features={{
                    fbTypes: ['mark', 'log', 'custom'],
                    voice: false,
                    tts: false,
                    inputGuide: false,
                    sandbox: false,
                    disableFooterHoverTranslate: true,
                    footerRunDetailPosition: 'afterCopy'
                  }}
                  chatType={ChatTypeEnum.log}
                  feedbackUserName={feedbackUserName}
                  onFeedbackSaved={onFeedbackSaved}
                />
              ) : null}
            </Box>

            {datasetCiteData && (
              <Box
                flex={'1 0 0'}
                w={0}
                mr={4}
                maxW={'460px'}
                h={'98%'}
                bg={'white'}
                boxShadow={
                  '0px 4px 10px 0px rgba(19, 51, 107, 0.10), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
                }
                borderRadius={'md'}
              >
                <ChatQuoteList
                  rawSearch={datasetCiteData.rawSearch}
                  metadata={datasetCiteData.metadata}
                  singleQuote={datasetCiteData.singleQuote}
                  onClose={() => setCiteModalData(undefined)}
                />
              </Box>
            )}
          </Flex>

          {!isPlugin && (
            <Flex
              bg="white"
              mx={6}
              py={6}
              h={'85px'}
              minH={'85px'}
              flexShrink={0}
              borderTop="1px solid"
              borderColor="myGray.200"
            >
              <DetailLogsModalFeedbackTypeFilter
                feedbackType={feedbackType}
                setFeedbackType={setFeedbackType}
                unreadOnly={unreadOnly}
                readChanges={readChanges}
                setUnreadOnly={setUnreadOnly}
                appId={appId}
                chatId={chatId}
                currentRecordId={feedbackRecordId}
                onRecordChange={handleRecordChange}
                menuButtonProps={{
                  color: 'myGray.700',
                  _active: {}
                }}
              />
            </Flex>
          )}
        </Flex>
      </MyBox>

      <Box zIndex={2} position={'fixed'} top={0} left={0} bottom={0} right={0} onClick={onClose} />
      <SandboxEditorModal />
    </>
  );
};

const Render = (props: Props) => {
  const { appId, chatId } = props;
  const [feedbackRecordId, setFeedbackRecordId] = useState<string | undefined>(undefined);

  const params = useMemo<GetPaginationRecordsBodyType>(() => {
    return {
      chatId,
      appId,
      loadCustomFeedbacks: true,
      type: GetChatTypeEnum.normal,
      includeDeleted: true
    };
  }, [appId, chatId]);

  const handleRecordChange = useCallback((recordId: string | undefined) => {
    setFeedbackRecordId(recordId);
  }, []);

  return (
    <ChatItemContextProvider
      showRouteToDatasetDetail={true}
      canDownloadSource={true}
      isShowCite={true}
      isShowFullText={true}
      showRunningStatus={true}
      showSkillReferences={true}
      showWholeResponse={true}
    >
      <ChatRecordContextProvider
        params={params}
        feedbackRecordId={feedbackRecordId}
        showPrevLoading={false}
      >
        <DetailLogsModal
          {...props}
          feedbackRecordId={feedbackRecordId}
          handleRecordChange={handleRecordChange}
        />
      </ChatRecordContextProvider>
    </ChatItemContextProvider>
  );
};
export default Render;
