import ShareBrand from '@/pageComponents/chat/ShareBrand';
import type { ShareBrandSession } from '@/pageComponents/chat/useShareBrandTracking';
import ComplianceTip from '@/components/common/ComplianceTip';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/router';
import { Box, Flex, IconButton } from '@chakra-ui/react';
import { streamFetch } from '@/web/common/api/fetch';
import SideBar from '@/components/SideBar';

import ChatBox from '@/components/core/chat/ChatContainer/ChatBox';
import type { StartChatFnProps } from '@/components/core/chat/ChatContainer/type';

import PageContainer from '@/components/PageContainer';
import { serviceSideProps } from '@/web/common/i18n/utils';
import { LANG_KEY, SHARE_LANG_KEY } from '@fastgpt/web/i18n/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getInitOutLinkChatInfo } from '@/web/core/chat/api';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';

import NextHead from '@/components/common/NextHead';
import { useContextSelector } from 'use-context-selector';
import ChatContextProvider, { ChatContext } from '@/web/core/chat/context/chatContext';
import {
  ChatSourceTypeEnum,
  GetChatTypeEnum,
  ChatSourceEnum
} from '@fastgpt/global/core/chat/constants';
import { useMount } from 'ahooks';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getNanoid } from '@fastgpt/global/common/string/tools';

import dynamic from 'next/dynamic';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { useShareChatStore } from '@/web/core/chat/storeShareChat';
import ChatItemContextProvider, { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import ChatRecordContextProvider, {
  ChatRecordContext
} from '@/web/core/chat/context/chatRecordContext';
import { getDisplayHistoryTitle } from '@/web/core/chat/context/historyTitleUtils';
import { useChatStore } from '@/web/core/chat/context/useChatStore';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { ChatTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';
import ChatHistorySidebar from '@/pageComponents/chat/slider/ChatSliderSidebar';
import ChatSliderMobileDrawer from '@/pageComponents/chat/slider/ChatSliderMobileDrawer';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import ChatLanguageSelector from '@/pageComponents/chat/LanguageSelector';
import ChatWindowHeader from '@/pageComponents/chat/ChatWindow/ChatWindowHeader';
import MyIcon from '@fastgpt/web/components/common/Icon';
import ToolMenu from '@/pageComponents/chat/ToolMenu';
import { mobileChatHeaderIconButtonStyle } from '@/pageComponents/chat/ChatWindow/headerIconButtonStyle';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { getAppChatSourceKey } from '@/web/core/chat/utils';
import { useAppChatGenerateStatusSync } from '@/pageComponents/chat/ChatWindow/useAppChatGenerateStatusSync';
import { postMarkChatRead } from '@/web/core/chat/history/api';
import { useSandboxEditor, useSandboxStatus } from '@/pageComponents/chat/SandboxEditor/hook';
import type { GetHistoriesBodyType } from '@fastgpt/global/openapi/core/chat/history/api';
import type { OutLinkBrandingType } from '@fastgpt/global/support/outLink/branding';
import type { FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isKnownAppType } from '@fastgpt/global/core/app/type';

const logger = getLogger(LogCategories.MODULE.CHAT.ITEM);

const CustomPluginRunBox = dynamic(() => import('@/pageComponents/chat/CustomPluginRunBox'));
const ChatQuoteList = dynamic(() => import('@/pageComponents/chat/ChatQuoteList'), {
  ssr: false
});

type Props = {
  appId: string;
  appName: string;
  appIntro: string;
  appAvatar: string;
  shareId: string;
  authToken: string;
  customUid: string;
  canDownloadSource: boolean;
  isShowCite: boolean;
  isShowFullText: boolean;
  showRunningStatus: boolean;
  showSkillReferences: boolean;
};

type BrandingPageProps = {
  brandDismissed: boolean;
  onDismissBrand: () => void;
  brandSession: React.MutableRefObject<ShareBrandSession>;
};

/**
 * 过滤分享链接 URL query 中的空值，避免 `?var=` 覆盖应用变量默认值或污染上下文。
 */
export const formatShareCustomVariables = (
  customVariables: Record<string, string | string[] | undefined>
) =>
  Object.fromEntries(
    Object.entries(customVariables).filter(([_, value]) => {
      if (value === undefined || value === '') return false;
      if (Array.isArray(value)) return value.some((item) => item !== '');
      return true;
    })
  );

/**
 * 合并分享链接外部变量与规范化后的表单变量：
 * 表单变量（含用户编辑、默认值回退和类型转换）优先，未声明的非空 URL 参数继续透传。
 */
export const mergeShareChatVariables = ({
  customVariables,
  formVariables
}: {
  customVariables: Record<string, string | string[] | undefined>;
  formVariables?: Record<string, any>;
}) => ({
  ...formatShareCustomVariables(customVariables),
  ...formVariables
});

const OutLink = (props: Props & BrandingPageProps) => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const {
    shareId = '',
    showHistory = '1',
    showHead = '1',
    authToken,
    customUid,
    showWorkorder,
    hideMenu = '0',
    ...customVariables
  } = router.query as {
    shareId: string;
    showHistory: '0' | '1';
    showHead: '0' | '1';
    authToken: string;
    showWorkorder: '0' | '1';
    hideMenu: '0' | '1';
    [key: string]: string;
  };
  const { isPc } = useSystem();
  const { outLinkAuthData, appId, chatId } = useChatStore();

  // Remove empty value field
  const formatedCustomVariables = useMemoEnhance(() => {
    return formatShareCustomVariables(customVariables);
  }, [customVariables]);

  const forbidLoadChatRef = useContextSelector(ChatContext, (v) => v.forbidLoadChat);
  const onChangeChatId = useContextSelector(ChatContext, (v) => v.onChangeChatId);
  const onOpenSlider = useContextSelector(ChatContext, (v) => v.onOpenSlider);
  const onCloseSlider = useContextSelector(ChatContext, (v) => v.onCloseSlider);

  const resetVariables = useContextSelector(ChatItemContext, (v) => v.resetVariables);
  const clearChatRecords = useContextSelector(ChatItemContext, (v) => v.clearChatRecords);
  const isPlugin = useContextSelector(ChatItemContext, (v) => v.isPlugin);
  const chatBoxData = useContextSelector(ChatItemContext, (v) => v.chatBoxData);
  const isSupportedAppType = isKnownAppType(chatBoxData.app.type);
  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const datasetCiteData = useContextSelector(ChatItemContext, (v) => v.datasetCiteData);
  const setCiteModalData = useContextSelector(ChatItemContext, (v) => v.setCiteModalData);
  const isShowCite = useContextSelector(ChatItemContext, (v) => v.isShowCite);

  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const onChatGenerateStatusChange = useAppChatGenerateStatusSync();
  const currentHistory = useContextSelector(ChatContext, (v) =>
    v.histories.find((item) => item.chatId === chatId && item.appId === appId)
  );
  const chatWindowTitle = getDisplayHistoryTitle({
    customTitle: currentHistory?.customTitle,
    title: chatBoxData.title,
    fallbackTitle: t('common:core.chat.New Chat')
  });

  const initSign = useRef(false);
  const [branding, setBranding] = useState<OutLinkBrandingType>();
  const [uploadLimits, setUploadLimits] = useState<FileUploadLimitsType>();
  const { data, loading } = useRequest(
    async () => {
      const shareId = outLinkAuthData?.shareId;
      const outLinkUid = outLinkAuthData?.outLinkUid;
      if (!outLinkUid || !shareId || forbidLoadChatRef.current) return;

      const res = await getInitOutLinkChatInfo({
        chatId,
        outLinkAuthData: {
          shareId,
          outLinkUid
        }
      });

      setChatBoxData({
        ...res,
        appId,
        sourceKey: getAppChatSourceKey(appId)
      });

      resetVariables({
        variables: {
          ...formatedCustomVariables,
          ...res.variables
        },
        variableList: res.app?.chatConfig?.variables
      });

      return res;
    },
    {
      manual: false,
      refreshDeps: [shareId, outLinkAuthData, chatId],
      onSuccess(res) {
        // 补写 chatId 时会跳过初始化；只用有效响应更新品牌和上传限制，避免 undefined 清空展示状态。
        if (res) {
          setBranding(res.branding);
          setUploadLimits(res.uploadLimits);
        }
      },
      onFinally() {
        forbidLoadChatRef.current = false;
      }
    }
  );
  const showChatContainer = !datasetCiteData || isPc;
  const showBrand = branding?.enabled === true && branding.showBrand && !props.brandDismissed;
  // 品牌跟随页面的桌面/移动断点，避免侧栏挤压聊天区后混入移动端布局。
  const narrowBrand = showBrand && !isPc;
  const wideBrand = showBrand && isPc;
  const complianceTipPlacement = narrowBrand ? 'external' : 'default';
  const headerBrand = wideBrand ? (
    <ShareBrand
      narrow={false}
      session={props.brandSession}
      outLinkAuthData={outLinkAuthData}
      onDismiss={props.onDismissBrand}
    />
  ) : undefined;

  const mobileHeaderAppName = props.appName || data?.app?.name || chatBoxData.app.name;
  const mobileHeaderAppAvatar = props.appAvatar || data?.app?.avatar || chatBoxData.app.avatar;
  const isShareAuthReady = !!outLinkAuthData?.shareId && !!outLinkAuthData?.outLinkUid;
  const { SandboxEntryIcon } = useSandboxStatus({
    appId: isShareAuthReady ? appId : '',
    chatId,
    outLinkAuthData,
    enabled: isShareAuthReady
  });
  const { SandboxEditorModal, onOpenSandboxModal } = useSandboxEditor({
    appId,
    chatId,
    outLinkAuthData,
    enabled: isShareAuthReady
  });

  useEffect(() => {
    if (initSign.current === false && data && isChatRecordsLoaded) {
      initSign.current = true;
      if (window !== top) {
        window.top?.postMessage({ type: 'shareChatReady' }, '*');
      }
    }
  }, [data, isChatRecordsLoaded]);

  const startChat = useCallback(
    async ({
      messages,
      controller,
      generatingMessage,
      variables,
      responseChatItemId,
      interruptId
    }: StartChatFnProps) => {
      if (!isKnownAppType(chatBoxData.app.type)) {
        return Promise.reject(new UserError(t('app:unknown_app_type_tip')));
      }
      const completionChatId = chatId || getNanoid();
      const histories = messages.slice(-1);

      //post message to report chat start
      window.top?.postMessage(
        {
          type: 'shareChatStart',
          data: {
            question: histories[0]?.content
          }
        },
        '*'
      );

      const { responseText } = await streamFetch({
        data: {
          messages: histories,
          variables: mergeShareChatVariables({
            customVariables: formatedCustomVariables,
            formVariables: variables
          }),
          responseChatItemId,
          ...(interruptId ? { interruptId } : {}),
          chatId: completionChatId,
          outLinkAuthData,
          retainDatasetCite: isShowCite,
          showSkillReferences: props.showSkillReferences
        },
        onMessage: generatingMessage,
        abortCtrl: controller
      });

      // 离开中断本地订阅时不回写旧 chatId，也不通知宿主已完成。
      if (!controller.signal.aborted) {
        // new chat
        if (completionChatId !== chatId) {
          onChangeChatId(completionChatId, true);
        }

        // hook message
        window.top?.postMessage(
          {
            type: 'shareChatFinish',
            data: {
              question: histories[0]?.content,
              answer: responseText
            }
          },
          '*'
        );
      }

      return { responseText, isNewChat: forbidLoadChatRef.current };
    },
    [
      chatBoxData.app.type,
      chatId,
      formatedCustomVariables,
      outLinkAuthData,
      isShowCite,
      props.showSkillReferences,
      forbidLoadChatRef,
      onChangeChatId,
      t
    ]
  );

  // window init
  const [isEmbed, setIdEmbed] = useState(true);
  useMount(() => {
    setIdEmbed(window !== top);
  });

  const RenderHistoryList = useMemo(() => {
    // 语言入口跟随历史侧栏挂载：PC 放侧栏底部，移动端抽屉外层已有内边距，避免重复留白。
    const footerSlot = (
      <Box flexShrink={0} p={isPc ? 3 : 0} mt="auto">
        <ChatLanguageSelector mode="share" onSelected={isPc ? undefined : onCloseSlider} />
      </Box>
    );

    const Children = (
      <ChatHistorySidebar
        menuConfirmButtonText={t('chat:confirm_to_clear_share_chat_history')}
        footerSlot={footerSlot}
      />
    );

    if (showHistory !== '1') return null;

    return isPc ? (
      <SideBar externalTrigger={!!datasetCiteData}>{Children}</SideBar>
    ) : (
      <ChatSliderMobileDrawer
        showHeader={false}
        showFooter={false}
        footerSlot={footerSlot}
        menuConfirmButtonText={t('common:core.chat.Confirm to clear history')}
      />
    );
  }, [isPc, datasetCiteData, onCloseSlider, showHistory, t]);

  return (
    <>
      <NextHead
        title={props.appName || data?.app?.name || 'AI'}
        desc={props.appIntro || data?.app?.intro}
        icon={props.appAvatar || data?.app?.avatar}
      />
      <Flex
        h={'full'}
        minH={0}
        minW={0}
        gap={datasetCiteData ? 0 : 4}
        {...(isEmbed ? { p: '0 !important' } : { p: [0, 5] })}
      >
        {showChatContainer && (
          <PageContainer
            flex={'1 0 0'}
            w={0}
            minH={0}
            minW={0}
            p={'0 !important'}
            insertProps={
              isEmbed
                ? {
                    borderWidth: 0,
                    borderRadius: 0,
                    boxShadow: 'none'
                  }
                : datasetCiteData
                  ? {
                      borderRadius: [0, '16px 0 0 16px']
                    }
                  : undefined
            }
          >
            <Flex h={'100%'} minH={0} minW={0} flexDirection={['column', 'row']}>
              {RenderHistoryList}

              {/* chat container */}
              <Flex
                bg="white"
                position={'relative'}
                h={[0, '100%']}
                minH={0}
                minW={0}
                w={['100%', 0]}
                flex={'1 0 0'}
                flexDirection={'column'}
              >
                {/* header */}
                <Box flexShrink={0}>
                  {showHead === '1' &&
                    !isPlugin &&
                    (isPc ? (
                      <ChatWindowHeader
                        title={chatWindowTitle}
                        history={chatRecords}
                        chatType={ChatTypeEnum.share}
                        rightActions={<SandboxEntryIcon onOpen={onOpenSandboxModal} />}
                        endActions={
                          showHistory !== '1' ? (
                            <>
                              <ChatLanguageSelector mode="share" placement="bottom-end" />
                              {headerBrand}
                            </>
                          ) : (
                            headerBrand
                          )
                        }
                      />
                    ) : (
                      <Flex
                        as="header"
                        minH="48px"
                        py={narrowBrand ? 2 : 0}
                        px={4}
                        bg="white"
                        alignItems="center"
                        justifyContent="space-between"
                        color="myGray.600"
                      >
                        {showHistory === '1' ? (
                          <IconButton
                            aria-label="Open history"
                            icon={
                              <MyIcon
                                name="core/chat/sidebar/menu"
                                w="20px"
                                h="20px"
                                color="currentColor"
                              />
                            }
                            variant="unstyled"
                            {...mobileChatHeaderIconButtonStyle}
                            onClick={onOpenSlider}
                          />
                        ) : (
                          <Box minW="36px" />
                        )}

                        <Flex
                          alignItems="center"
                          minW={0}
                          flex="1"
                          justifyContent="center"
                          flexDirection="column"
                          px={3}
                        >
                          <Flex
                            alignItems="center"
                            justifyContent="center"
                            minW={0}
                            maxW="100%"
                            gap={2}
                          >
                            {!!mobileHeaderAppAvatar && (
                              <Avatar
                                src={mobileHeaderAppAvatar}
                                w="24px"
                                h="24px"
                                borderRadius="6px"
                                flexShrink={0}
                              />
                            )}
                            <MyTooltip label={mobileHeaderAppName} showOnlyWhenOverflow>
                              <Box
                                minW={0}
                                fontSize="16px"
                                fontWeight={500}
                                color="myGray.900"
                                overflow="hidden"
                                whiteSpace="nowrap"
                                textOverflow="clip"
                              >
                                {mobileHeaderAppName}
                              </Box>
                            </MyTooltip>
                          </Flex>
                          {narrowBrand && <ComplianceTip type="chat" pt={0} pb={0} />}
                        </Flex>

                        <Flex
                          minW="36px"
                          flexShrink={0}
                          alignItems="center"
                          justifyContent="flex-end"
                          gap={1}
                          // 工单宿主右上角关闭按钮由操作组容器在布局中统一让位，避免仅位移按钮时标题挤入图标区。
                          pr={showWorkorder !== undefined ? '32px' : 0}
                        >
                          {showHistory !== '1' && <ChatLanguageSelector mode="share" isCollapsed />}
                          {hideMenu !== '1' && (
                            <ToolMenu history={chatRecords} chatType={ChatTypeEnum.share} />
                          )}
                        </Flex>
                      </Flex>
                    ))}
                  {/* 无常规页头时仍保留品牌所在的 header 行，避免覆盖聊天内容。 */}
                  {headerBrand && (isPlugin || showHead !== '1') && (
                    <Flex as="header" h="56px" px={5} alignItems="center" justifyContent="flex-end">
                      {headerBrand}
                    </Flex>
                  )}
                  {narrowBrand && (showHead !== '1' || isPlugin) && (
                    <Flex
                      as="header"
                      minH="48px"
                      px={4}
                      py={2}
                      direction="column"
                      alignItems="center"
                      justifyContent="center"
                    >
                      <Box textAlign="center" fontWeight={500}>
                        {mobileHeaderAppName}
                      </Box>
                      <ComplianceTip type="chat" pt={0} pb={0} />
                    </Flex>
                  )}
                </Box>
                {!loading && !isSupportedAppType && (
                  <Box
                    px={4}
                    py={2}
                    bg={'myGray.50'}
                    borderBottom={'1px solid'}
                    borderColor={'myGray.200'}
                    fontSize={'xs'}
                    color={'myGray.600'}
                    textAlign={'center'}
                  >
                    {t('app:unknown_app_type_tip')}
                  </Box>
                )}
                {/* chat box */}
                <Box flex={1} minH={0} minW={0} overflow={'hidden'} bg={'white'}>
                  {isPlugin ? (
                    <CustomPluginRunBox
                      complianceTipPlacement={complianceTipPlacement}
                      isReady={!loading}
                      appId={appId}
                      chatId={chatId}
                      outLinkAuthData={outLinkAuthData}
                      fileUploadLimits={uploadLimits}
                      initialVariables={formatedCustomVariables}
                      onNewChat={() => {
                        clearChatRecords();
                        onChangeChatId(getNanoid());
                      }}
                      onStartChat={startChat}
                      onMarkChatRead={postMarkChatRead}
                      onChatGenerateStatusChange={onChatGenerateStatusChange}
                    />
                  ) : (
                    <ChatBox
                      complianceTipPlacement={complianceTipPlacement}
                      isReady={!loading}
                      sourceTarget={{ sourceType: ChatSourceTypeEnum.app, sourceId: appId }}
                      chatId={chatId}
                      outLinkAuthData={outLinkAuthData}
                      fileUploadLimits={uploadLimits}
                      features={{
                        autoResume: true,
                        fbTypes: ['user'],
                        workorder: showWorkorder === '1',
                        quickReplies: true,
                        inputGuide: true,
                        voice: true,
                        tts: true,
                        sandbox: true
                      }}
                      onStartChat={isSupportedAppType ? startChat : undefined}
                      onMarkChatRead={postMarkChatRead}
                      onChatGenerateStatusChange={onChatGenerateStatusChange}
                      chatType={ChatTypeEnum.share}
                    />
                  )}
                </Box>
                {narrowBrand && (
                  <ShareBrand
                    narrow
                    session={props.brandSession}
                    outLinkAuthData={outLinkAuthData}
                    onDismiss={props.onDismissBrand}
                  />
                )}
                <SandboxEditorModal />
              </Flex>
            </Flex>
          </PageContainer>
        )}

        {datasetCiteData && (
          <PageContainer
            flex={'1 0 0'}
            w={0}
            maxW={'560px'}
            p={'0 !important'}
            insertProps={
              isEmbed
                ? {
                    borderWidth: 0,
                    borderLeftWidth: '1px',
                    borderLeftStyle: 'solid',
                    borderLeftColor: 'myGray.200',
                    borderRadius: 0,
                    boxShadow: 'none'
                  }
                : {
                    borderLeft: '1px solid',
                    borderLeftColor: 'myGray.200',
                    borderRadius: [0, '0 16px 16px 0']
                  }
            }
          >
            <ChatQuoteList
              rawSearch={datasetCiteData.rawSearch}
              metadata={datasetCiteData.metadata}
              singleQuote={datasetCiteData.singleQuote}
              onClose={() => setCiteModalData(undefined)}
            />
          </PageContainer>
        )}
      </Flex>
    </>
  );
};

const Render = (props: Props) => {
  // 临时关闭和曝光去重属于页面生命周期，不随 chatId、历史或布局组件重建。
  const [brandDismissed, setBrandDismissed] = useState(false);
  const brandSession = useRef<ShareBrandSession>({ exposed: false, eventId: getNanoid(24) });
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { shareId, authToken, customUid, appId } = props;
  const { localUId, setLocalUId, loaded } = useShareChatStore();
  const {
    source,
    chatId,
    appId: chatStoreAppId,
    setSource,
    setAppId,
    setOutLinkAuthData,
    loaded: chatStoreLoaded
  } = useChatStore();

  const outLinkUid = authToken || customUid || localUId || '';
  const chatHistoryProviderParams = useMemoEnhance<GetHistoriesBodyType>(() => {
    return {
      outLinkAuthData: {
        shareId,
        outLinkUid
      }
    };
  }, [outLinkUid, shareId]);
  const outLinkAuthData = useMemoEnhance(() => {
    return {
      shareId,
      outLinkUid
    };
  }, [outLinkUid, shareId]);
  const chatRecordProviderParams = useMemoEnhance(() => {
    return {
      outLinkAuthData,
      chatId,
      type: GetChatTypeEnum.outLink
    };
  }, [outLinkAuthData, chatId]);

  useEffect(() => {
    if (!chatStoreLoaded) return;

    setSource('share');
  }, [chatStoreLoaded, setSource]);

  // Set default localUId
  useEffect(() => {
    if (loaded) {
      if (!localUId) {
        setLocalUId(`shareChat-${Date.now()}-${getNanoid(24)}`);
      }
    }
  }, [loaded, localUId, setLocalUId]);

  // Init outLinkAuthData
  useEffect(() => {
    if (!chatStoreLoaded || !outLinkAuthData.outLinkUid) return;

    setOutLinkAuthData(outLinkAuthData);
    return () => {
      setOutLinkAuthData();
    };
  }, [chatStoreLoaded, outLinkAuthData, setOutLinkAuthData]);

  // Watch appId
  useEffect(() => {
    if (!chatStoreLoaded) return;

    setAppId(appId);
  }, [appId, chatStoreLoaded, setAppId]);
  useMount(() => {
    if (!appId) {
      toast({
        status: 'warning',
        title: t('chat:invalid_share_url')
      });
    }
  });

  const isCurrentChatLinkReady =
    chatStoreLoaded &&
    source === ChatSourceEnum.share &&
    chatStoreAppId === appId &&
    outLinkAuthData.shareId === shareId &&
    outLinkAuthData.outLinkUid === outLinkUid &&
    !!appId &&
    !!outLinkUid;

  return isCurrentChatLinkReady ? (
    <ChatContextProvider params={chatHistoryProviderParams}>
      <ChatItemContextProvider
        showRouteToDatasetDetail={false}
        showWholeResponse={false}
        canDownloadSource={props.canDownloadSource}
        isShowCite={props.isShowCite}
        isShowFullText={props.isShowFullText}
        showRunningStatus={props.showRunningStatus}
        showSkillReferences={props.showSkillReferences}
      >
        <ChatRecordContextProvider params={chatRecordProviderParams}>
          {/* 分享身份切换时重建页面状态，避免沿用旧品牌或接收旧身份的初始化结果。 */}
          <OutLink
            key={JSON.stringify([shareId, outLinkUid])}
            {...props}
            brandDismissed={brandDismissed}
            onDismissBrand={() => setBrandDismissed(true)}
            brandSession={brandSession}
          />
        </ChatRecordContextProvider>
      </ChatItemContextProvider>
    </ChatContextProvider>
  ) : (
    <NextHead title={props.appName} desc={props.appIntro} icon={props.appAvatar} />
  );
};

export default React.memo(Render);

/** Load public share metadata without exposing other publishing channels. */
export async function getServerSideProps(context: any) {
  const shareId = context?.query?.shareId || '';
  const authToken = context?.query?.authToken || '';
  const customUid = context?.query?.customUid || '';

  const shareMeta = await (async () => {
    try {
      // 分享页只公开分享渠道，不能用其他渠道的 ID 读取应用信息。
      const outLink = await injectRepo(OutLinkRepoToken).findPublicShareMetaByShareId({ shareId });
      if (!outLink) return undefined;

      // 应用层按 appId 显式回表窄摘要，1:1 保持原 `.populate('associatedApp')` 展示语义并隔离无关历史脏字段。
      const associatedApp = await injectRepo(AppRepoToken).findFavouriteSummaryById({
        id: outLink.appId
      });

      return {
        outLink,
        associatedApp
      };
    } catch (error) {
      logger.error('getServerSideProps failed', {
        error,
        shareId
      });
      return undefined;
    }
  })();

  return {
    props: {
      appId: shareMeta?.outLink.appId ?? '',
      appName: shareMeta?.associatedApp?.name ?? 'AI',
      appAvatar: shareMeta?.associatedApp?.avatar ?? '',
      appIntro: shareMeta?.associatedApp?.intro ?? 'AI',
      canDownloadSource: shareMeta?.outLink.canDownloadSource ?? false,
      isShowCite: shareMeta?.outLink.showCite ?? false,
      isShowFullText: shareMeta?.outLink.showFullText ?? false,
      showRunningStatus: shareMeta?.outLink.showRunningStatus ?? false,
      showSkillReferences: shareMeta?.outLink.showSkillReferences ?? false,
      shareId: shareId ?? '',
      authToken: authToken ?? '',
      customUid,
      // 分享页同样挂载全局 Layout，预加载强制成员名弹窗所需的 namespace。
      ...(await serviceSideProps({
        content: context,
        ns: ['file', 'app', 'chat', 'workflow', 'account_team'],
        options: {
          langCookieKey: SHARE_LANG_KEY,
          fallbackLangCookieKey: LANG_KEY
        }
      }))
    }
  };
}
