'use client';
import React, { useEffect, useState } from 'react';
import { Box } from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import Loading from '@fastgpt/web/components/common/MyLoading';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useTranslation } from 'next-i18next';
import { useRouter } from 'next/router';
import { useRequiredQueryParam } from '@/web/common/hooks/useRequiredQueryParam';
import NextHead from '@/components/common/NextHead';
import { useContextSelector } from 'use-context-selector';
import AppContextProvider, { AppContext, TabEnum } from '@/pageComponents/app/detail/context';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { isKnownAppType } from '@fastgpt/global/core/app/type';
import { useChatStore } from '@/web/core/chat/context/useChatStore';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { shouldRouteReadOnlyAppToLogs } from '@/pageComponents/app/detail/permissionRouting';

const SimpleEdit = dynamic(() => import('@/pageComponents/app/detail/Edit/SimpleApp'));
const AgentEdit = dynamic(() => import('@/pageComponents/app/detail/Edit/ChatAgent'));
const Workflow = dynamic(() => import('@/pageComponents/app/detail/Workflow'));
const Plugin = dynamic(() => import('@/pageComponents/app/detail/Plugin'));
const MCPTools = dynamic(() => import('@/pageComponents/app/detail/Edit/MCPTools'));
const HTTPTools = dynamic(() => import('@/pageComponents/app/detail/Edit/HTTPTools'));

const AppDetail = () => {
  const { t } = useTranslation();
  const { appId: storeAppId, source, setAppId, setSource } = useChatStore();
  const appId = useContextSelector(AppContext, (e) => e.appId);
  const appDetail = useContextSelector(AppContext, (e) => e.appDetail);
  const currentTab = useContextSelector(AppContext, (e) => e.currentTab);
  const route2Tab = useContextSelector(AppContext, (e) => e.route2Tab);
  const isCurrentAppLoaded = !!appDetail._id && appDetail._id === appId;
  const isChatStoreReady = source === ChatSourceEnum.test && storeAppId === appDetail._id;
  const isSupportedType = isKnownAppType(appDetail.type);

  useEffect(() => {
    setSource(ChatSourceEnum.test);
    if (isCurrentAppLoaded) {
      setAppId(appDetail._id);

      if (
        isSupportedType &&
        shouldRouteReadOnlyAppToLogs({
          hasWritePermission: appDetail.permission.hasWritePer,
          currentTab
        })
      ) {
        route2Tab(TabEnum.logs);
      }
    }
  }, [
    appDetail._id,
    appDetail.permission.hasWritePer,
    currentTab,
    isCurrentAppLoaded,
    isSupportedType,
    route2Tab,
    setAppId,
    setSource
  ]);

  return (
    <>
      <NextHead resourceName={isCurrentAppLoaded ? appDetail.name : undefined} />
      <Box h={'100%'} position={'relative'} bg={'myGray.25'}>
        {!isCurrentAppLoaded || !isChatStoreReady ? (
          <Loading fixed={false} />
        ) : !isSupportedType ? (
          <EmptyTip text={t('app:unknown_app_type_tip')} />
        ) : (
          <>
            {appDetail.type === AppTypeEnum.simple && <SimpleEdit key={appDetail._id} />}
            {appDetail.type === AppTypeEnum.chatAgent && <AgentEdit key={appDetail._id} />}
            {appDetail.type === AppTypeEnum.workflow && <Workflow key={appDetail._id} />}
            {appDetail.type === AppTypeEnum.workflowTool && <Plugin key={appDetail._id} />}
            {appDetail.type === AppTypeEnum.mcpToolSet && <MCPTools key={appDetail._id} />}
            {appDetail.type === AppTypeEnum.httpToolSet && <HTTPTools key={appDetail._id} />}
          </>
        )}
      </Box>
    </>
  );
};

const Provider = () => {
  const { query } = useRouter();
  const appId = useRequiredQueryParam('appId', {
    fallbackRoute: '/dashboard/agent'
  });
  const requestsPublished = query.version === 'published';
  const [entry, setEntry] = useState({
    appId,
    requestsPublished,
    publishedVisits: Number(requestsPublished)
  });
  // 清理地址栏时沿用本次编辑器实例，只有切换应用或重新请求发布版本才建立新会话。
  if (entry.appId !== appId || entry.requestsPublished !== requestsPublished) {
    setEntry({
      appId,
      requestsPublished,
      publishedVisits:
        (entry.appId === appId ? entry.publishedVisits : 0) + Number(requestsPublished)
    });
  }

  if (!appId) {
    return null;
  }

  return (
    <AppContextProvider
      key={`${appId}:${entry.publishedVisits}`}
      openPublishedVersion={entry.publishedVisits > 0}
    >
      <AppDetail />
    </AppContextProvider>
  );
};

export default Provider;
