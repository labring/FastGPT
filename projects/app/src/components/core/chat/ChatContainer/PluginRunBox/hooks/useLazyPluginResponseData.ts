import { useMemo } from 'react';
import { useContextSelector } from 'use-context-selector';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getChatResDataSkeleton } from '@/web/core/chat/record/api';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { mergeHydratedNodeResponses } from '../../../components/WholeResponseModal/responseData';
import {
  fetchHydratedNodeMap,
  useLazyRuntimeScope,
  useScopedAsyncRequest
} from '../../../components/WholeResponseModal/useLazyNodeResponse';
import { PluginRunContext } from '../context';

export type LazyPluginResponseDataState = {
  isLoading: boolean;
  hasError: boolean;
  retry: () => void;
};

/** 插件运行结果按需懒加载：`requirePluginOutput` 首拉单 RTT 水合 `pluginOutput`，切 Tab 按需补拉该单节点。 */
export const useLazyPluginResponseData = ({
  requirePluginOutput = false
}: { requirePluginOutput?: boolean } = {}): LazyPluginResponseDataState => {
  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const loadedChatId = useContextSelector(ChatRecordContext, (v) => v.loadedChatId);
  const isChatting = useContextSelector(PluginRunContext, (v) => v.isChatting);
  const { chatId, authScopeKey, authTarget } = useLazyRuntimeScope();

  const aiRecord = useMemo(
    () => [...chatRecords].reverse().find((item) => item.obj === ChatRoleEnum.AI),
    [chatRecords]
  );
  const targetDataId = aiRecord?.dataId;
  const pluginOutputNode = useMemo(
    () => aiRecord?.responseData?.find((item) => item.moduleType === FlowNodeTypeEnum.pluginOutput),
    [aiRecord?.responseData]
  );
  const fetchMode =
    aiRecord?.responseData === undefined
      ? 'skeleton'
      : requirePluginOutput && pluginOutputNode?.offloaded && pluginOutputNode.id
        ? 'pluginOutputNode'
        : null;
  const ready =
    !isChatting && isChatRecordsLoaded && chatId && loadedChatId === chatId && targetDataId;
  const requestKey =
    ready && fetchMode
      ? `${authScopeKey}|${chatId}|${targetDataId}|${fetchMode}|${requirePluginOutput ? 'out' : 'skel'}|${pluginOutputNode?.id ?? ''}`
      : null;

  return useScopedAsyncRequest({
    requestKey,
    fetcher: async (ctrl) =>
      fetchMode !== 'skeleton'
        ? fetchHydratedNodeMap(
            { authTarget, chatId, dataId: targetDataId, node: pluginOutputNode },
            ctrl
          )
        : getChatResDataSkeleton(
            {
              ...authTarget,
              chatId: chatId ?? '',
              dataId: targetDataId ?? '',
              ...(requirePluginOutput ? { hydratePluginOutput: true } : {})
            },
            { cancelToken: ctrl }
          ),
    onSuccess: (result) => {
      if (!result) return false;
      setChatRecords((prev) =>
        prev.map((item) => {
          if (item.obj !== ChatRoleEnum.AI || item.dataId !== targetDataId) return item;
          const responseData = Array.isArray(result)
            ? result
            : item.responseData
              ? mergeHydratedNodeResponses({
                  tree: item.responseData,
                  hydratedNodes: result.indexed
                })
              : item.responseData;
          return { ...item, responseData };
        })
      );
      return true;
    }
  });
};
