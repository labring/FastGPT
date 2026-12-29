import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useContextSelector } from 'use-context-selector';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { getChatResData } from '@/web/core/chat/record/api';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { toChatAuthApiTarget } from '@/web/core/chat/utils';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import { PluginRunContext } from '../context';

export type LazyPluginResponseDataState = {
  isLoading: boolean;
  hasError: boolean;
  retry: () => void;
};

const isRequestCanceled = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? error.code : undefined;
  const name = 'name' in error ? error.name : undefined;
  return code === 'ERR_CANCELED' || name === 'CanceledError' || name === 'AbortError';
};

/**
 * 插件运行结果的按需懒加载 Hook：
 * 列表接口默认 `responseDetailMode: 'preview'`，仅在 `loadedChatId === chatId` 且缺少 `responseData` 时
 * 经 `getResData` 拉取完整详情，以 `requestSeqRef` + `AbortController` 防跨会话竞态；遇 503 不缓存空数组。
 */
export const useLazyPluginResponseData = (): LazyPluginResponseDataState => {
  const chatRecords = useContextSelector(ChatRecordContext, (v) => v.chatRecords);
  const setChatRecords = useContextSelector(ChatRecordContext, (v) => v.setChatRecords);
  const isChatRecordsLoaded = useContextSelector(ChatRecordContext, (v) => v.isChatRecordsLoaded);
  const loadedChatId = useContextSelector(ChatRecordContext, (v) => v.loadedChatId);
  const isChatting = useContextSelector(PluginRunContext, (v) => v.isChatting);

  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);

  const aiRecord = useMemo(
    () => [...chatRecords].reverse().find((item) => item.obj === ChatRoleEnum.AI),
    [chatRecords]
  );
  const targetDataId = aiRecord?.dataId;
  const hasResponseData = aiRecord?.responseData !== undefined;

  const [retryTick, setRetryTick] = useState(0);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const shouldFetch = Boolean(
    !isChatting &&
    isChatRecordsLoaded &&
    chatId &&
    loadedChatId === chatId &&
    targetDataId &&
    !hasResponseData
  );
  const authScopeKey = `${sourceTarget.sourceType}:${sourceTarget.sourceId}:${outLinkAuthData?.shareId ?? ''}:${outLinkAuthData?.outLinkUid ?? ''}`;
  const fetchKey = shouldFetch ? `${authScopeKey}|${chatId}|${targetDataId}|${retryTick}` : null;

  const retry = useCallback(() => {
    setFailedKey(null);
    setRetryTick((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!fetchKey || !chatId || !targetDataId) return;

    const seq = ++requestSeqRef.current;
    const controller = new AbortController();
    const authTarget = toChatAuthApiTarget({ sourceTarget, outLinkAuthData });

    void getChatResData(
      { ...authTarget, chatId, dataId: targetDataId },
      { cancelToken: controller }
    )
      .then((responseData) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setChatRecords((prev) =>
          prev.map((item) =>
            item.obj === ChatRoleEnum.AI && item.dataId === targetDataId
              ? { ...item, responseData }
              : item
          )
        );
        setSettledKey(fetchKey);
      })
      .catch((error) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted || isRequestCanceled(error))
          return;
        // 严禁在 503 或网络故障时写回空数组缓存，保留未加载态以支持原地重试。
        setFailedKey(fetchKey);
      });

    return () => controller.abort();
  }, [chatId, fetchKey, outLinkAuthData, setChatRecords, sourceTarget, targetDataId]);

  const hasError = Boolean(fetchKey && failedKey === fetchKey);
  const isLoading = Boolean(fetchKey && failedKey !== fetchKey && settledKey !== fetchKey);

  return { isLoading, hasError, retry };
};
