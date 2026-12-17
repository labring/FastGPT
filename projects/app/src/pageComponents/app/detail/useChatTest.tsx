import { useUserStore } from '@/web/support/user/useUserStore';
import React, { useCallback, useEffect, useMemo } from 'react';
import type { StartChatFnProps } from '@/components/core/chat/ChatContainer/type';
import { streamFetch } from '@/web/common/api/fetch';
import { useMemoizedFn } from 'ahooks';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from './context';
import { type StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { type StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import dynamic from 'next/dynamic';
import { type AppChatConfigType } from '@fastgpt/global/core/app/type';
import ChatBox from '@/components/core/chat/ChatContainer/ChatBox';
import { useChatStore } from '@/web/core/chat/context/useChatStore';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getInitChatInfo } from '@/web/core/chat/api';
import { useTranslation } from 'next-i18next';
import { ChatTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getAppChatSourceKey } from '@/web/core/chat/utils';
import { Box, type BoxProps } from '@chakra-ui/react';
import { checkStoreWorkflowBeforeRunOrPublish } from '@/web/core/workflow/service';

const PluginRunBox = dynamic(() => import('@/components/core/chat/ChatContainer/PluginRunBox'));

export const useChatTest = ({
  nodes,
  edges,
  chatConfig = {},
  isReady,
  boxBodyProps,
  getResourceNodes
}: {
  nodes: StoreNodeItemType[];
  edges: StoreEdgeItemType[];
  chatConfig: AppChatConfigType;
  isReady: boolean;
  boxBodyProps?: BoxProps;
  /** 仅供本地检查的资源详情，避免序列化工具后丢失失效标记和必填输入定义。 */
  getResourceNodes?: () => Parameters<
    typeof checkStoreWorkflowBeforeRunOrPublish
  >[0]['resourceNodes'];
}) => {
  const { t } = useTranslation();
  const { userInfo } = useUserStore();
  const { setChatId, chatId, appId } = useChatStore();
  const appDetail = useContextSelector(AppContext, (v) => v.appDetail);

  const startChat = useMemoizedFn(
    async ({
      messages,
      responseChatItemId,
      interruptId,
      interruptAnswers,
      controller,
      generatingMessage,
      variables
    }: StartChatFnProps) => {
      const histories = messages.slice(-1);

      const checkResult = await checkStoreWorkflowBeforeRunOrPublish({
        appId,
        resourceNodes: getResourceNodes?.(),
        nodes,
        edges,
        chatConfig,
        t
      });
      if (checkResult.hasError) {
        throw new Error(
          checkResult.firstErrorIssue?.message ?? t('common:core.workflow.Check Failed')
        );
      }

      // 流请求，获取数据
      const { responseText } = await streamFetch({
        url: '/api/core/chat/chatTest',
        data: {
          // Send histories and user messages
          messages: histories,
          nodes,
          edges,
          variables,
          responseChatItemId,
          ...(interruptId ? { interruptId } : {}),
          ...(interruptAnswers && interruptAnswers.length > 0 ? { interruptAnswers } : {}),
          appId,
          appName: t('chat:chat_test_app', { name: appDetail.name }),
          chatId,
          chatConfig
        },
        onMessage: generatingMessage,
        abortCtrl: controller
      });

      return { responseText };
    }
  );

  const setChatBoxData = useContextSelector(ChatItemContext, (v) => v.setChatBoxData);
  const variablesForm = useContextSelector(ChatItemContext, (v) => v.variablesForm);
  const resetVariables = useContextSelector(ChatItemContext, (v) => v.resetVariables);
  const clearChatRecords = useContextSelector(ChatItemContext, (v) => v.clearChatRecords);

  const variableList = useMemo(() => chatConfig.variables, [chatConfig.variables]);
  const appSourceKey = useMemo(() => getAppChatSourceKey(appId), [appId]);

  const pluginInputs = useMemo(() => {
    return nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput)?.inputs || [];
  }, [nodes]);

  /**
   * 同步测试对话的基础上下文。
   * ChatBox 的刷新恢复依赖 chatBoxData.sourceKey/chatId 与当前 props 完全一致，否则不会触发 enableAutoResume。
   */
  useEffect(() => {
    setChatBoxData((prev) => {
      const isSameChat = prev.sourceKey === appSourceKey && prev.chatId === chatId;

      return {
        ...prev,
        userAvatar: userInfo?.avatar ?? undefined,
        sourceKey: appSourceKey,
        appId,
        chatId,
        chatGenerateStatus: isSameChat ? prev.chatGenerateStatus : undefined,
        hasBeenRead: isSameChat ? prev.hasBeenRead : undefined,
        activeInterrupts: isSameChat ? prev.activeInterrupts : undefined,
        app: {
          chatConfig,
          name: appDetail.name,
          avatar: appDetail.avatar,
          type: appDetail.type,
          pluginInputs
        }
      };
    });
  }, [
    appDetail.avatar,
    appDetail.name,
    appDetail.type,
    appId,
    appSourceKey,
    chatId,
    chatConfig,
    pluginInputs,
    setChatBoxData,
    userInfo?.avatar
  ]);

  // init chat data
  const { loading } = useRequest(
    async () => {
      if (!appId || !chatId) return;
      const res = await getInitChatInfo({ appId, chatId });
      resetVariables({
        variables: res.variables,
        variableList: variableList ?? res.app?.chatConfig?.variables
      });
      /**
       * 与线上一致：同步会话生成状态。
       * 这里也写回 appId/chatId，避免 init 返回后覆盖链路缺字段导致刷新恢复条件不成立。
       */
      setChatBoxData((prev) => ({
        ...prev,
        appId,
        sourceKey: getAppChatSourceKey(appId),
        chatId: res.chatId || chatId,
        title: res.title,
        chatGenerateStatus: res.chatGenerateStatus,
        hasBeenRead: res.hasBeenRead,
        activeInterrupts: res.activeInterrupts
      }));
    },
    {
      manual: false,
      refreshDeps: [appId, chatId]
    }
  );

  const restartChat = useCallback(() => {
    clearChatRecords();
    setChatId();
  }, [clearChatRecords, setChatId]);

  // 新增变量时候，自动加入默认值
  const { getValues, setValue } = variablesForm;
  useEffect(() => {
    if (variableList) {
      variableList.forEach((item) => {
        const val = getValues(`variables.${item.key}`);
        if (item.defaultValue !== undefined && (val === undefined || val === null || val === '')) {
          setValue(`variables.${item.key}`, item.defaultValue);
        }
      });
    }
  }, [getValues, setValue, variableList]);

  const CustomChatContainer = useMemoizedFn(() =>
    appDetail.type === AppTypeEnum.workflowTool ? (
      <Box
        p={5}
        h={'100%'}
        minH={0}
        minW={0}
        overflowY={'auto'}
        display={'flex'}
        flexDirection={'column'}
      >
        <PluginRunBox
          isReady={isReady}
          appId={appId}
          chatId={chatId}
          fileUploadMode="draft"
          onNewChat={restartChat}
          onStartChat={startChat}
        />
      </Box>
    ) : (
      <ChatBox
        isReady={isReady}
        sourceTarget={{ sourceType: ChatSourceTypeEnum.app, sourceId: appId }}
        chatId={chatId}
        boxBodyProps={boxBodyProps}
        features={{
          fbTypes: ['mark'],
          autoResume: true,
          quickReplies: true,
          inputGuide: true,
          voice: true,
          tts: true,
          sandbox: true
        }}
        chatType={ChatTypeEnum.test}
        onStartChat={startChat}
      />
    )
  );

  return {
    ChatContainer: CustomChatContainer,
    restartChat,
    loading
  };
};

export default function Dom() {
  return <></>;
}
