import type { ScrollProps } from '@fastgpt/web/components/common/ScrollList';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useLatest, useMemoizedFn } from 'ahooks';
import { useRouter } from 'next/router';
import React, { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createContext } from 'use-context-selector';
import {
  delClearChatHistories,
  delChatHistoryById,
  putChatHistory,
  getChatHistories,
  getChatHistoryStatus
} from '../history/api';
import { type ChatHistoryItemType } from '@fastgpt/global/core/chat/type';
import { useDisclosure } from '@chakra-ui/react';
import { useChatStore } from './useChatStore';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import type {
  GetHistoriesBodyType,
  UpdateHistoryBodyType
} from '@fastgpt/global/openapi/core/chat/history/api';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { normalizeHistoryTitle, upsertHistoryTitle } from './historyTitleUtils';
import { toChatAuthApiTarget, type ChatSourceTarget } from '../utils';
import { useUserStore } from '@/web/support/user/useUserStore';
import { clearChatInputDrafts, removeChatInputDraft } from '../inputDraft/storage';

type UpdateHistoryParams = Pick<UpdateHistoryBodyType, 'chatId' | 'customTitle' | 'top'>;

export type SyncHistoryStatusParams = {
  appId: string;
  chatId: string;
  status: ChatGenerateStatusEnum;
  hasBeenRead?: boolean;
  title?: string;
  fallbackTitle?: string;
};

type ChatContextValueType = {
  params: GetHistoriesBodyType;
};
type ChatContextType = {
  onUpdateHistory: (data: UpdateHistoryParams) => void;
  onDelHistory: (chatId: string) => Promise<undefined>;
  onClearHistories: () => Promise<undefined>;
  isOpenSlider: boolean;
  onCloseSlider: () => void;
  onOpenSlider: () => void;
  syncHistoryStatus: (data: SyncHistoryStatusParams) => void;
  forbidLoadChat: React.MutableRefObject<boolean>;
  onChangeChatId: (chatId?: string, forbid?: boolean) => void;
  loadHistories: (options?: { silent?: boolean }) => void;
  scrollProps: ScrollProps;
  onChangeAppId: (appId: string) => void;
  isLoading: boolean;
  isInitialLoading: boolean;
  histories: ChatHistoryItemType[];
  onUpdateHistoryTitle: ({ chatId, newTitle }: { chatId: string; newTitle: string }) => void;
};

/*
  主要存放历史记录数据。
  同时还存放外部链接鉴权信息，不会在 chatTest 下使用
*/
/** 无 Provider 时（如应用编排「调试」页）侧栏历史不存在，用空实现避免抛错 */
export const ChatContext = createContext<ChatContextType>({
  histories: [],
  onUpdateHistoryTitle: () => {},
  scrollProps: {},
  loadHistories: () => {},
  syncHistoryStatus: () => {},
  onUpdateHistory: () => {},
  onDelHistory: async () => undefined,
  onClearHistories: async () => undefined,
  isOpenSlider: false,
  onCloseSlider: () => {},
  onOpenSlider: () => {},
  forbidLoadChat: { current: false },
  onChangeChatId: () => {},
  onChangeAppId: () => {},
  isLoading: false,
  isInitialLoading: false
});

// 清理孤立乐观项需同时满足最小轮询次数与最小耗时，避免切窗/visibilitychange 高频触发 poll 在几秒内误删仍在首包前的会话。
const PENDING_EXPIRE_MIN_POLLS = 6;
const PENDING_EXPIRE_MIN_MS = 25_000;

const ChatContextProvider = ({
  children,
  params,
  disabled = false
}: ChatContextValueType & { children: ReactNode; disabled?: boolean }) => {
  const router = useRouter();

  const forbidLoadChat = useRef(false);
  const { chatId, setChatId, outLinkAuthData } = useChatStore();
  const historyAppId = typeof params.appId === 'string' ? params.appId : '';
  const tmbId = useUserStore((state) => state.userInfo?.team?.tmbId);
  const historySkillId = typeof params.skillId === 'string' ? params.skillId : '';
  const historyOutLinkAuthData = useMemo(() => {
    const paramsOutLinkAuthData =
      params.outLinkAuthData && typeof params.outLinkAuthData === 'object'
        ? params.outLinkAuthData
        : undefined;

    return paramsOutLinkAuthData ?? outLinkAuthData;
  }, [outLinkAuthData, params.outLinkAuthData]);
  const historySourceTarget = useMemo<ChatSourceTarget>(
    () =>
      historySkillId
        ? {
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: historySkillId
          }
        : {
            sourceType: params.sourceType ?? ChatSourceTypeEnum.app,
            sourceId: historyAppId
          },
    [historyAppId, historySkillId, params.sourceType]
  );
  const historyTargetParams = useMemo(
    () =>
      toChatAuthApiTarget({
        sourceTarget: historySourceTarget,
        outLinkAuthData: historyOutLinkAuthData
      }),
    [historyOutLinkAuthData, historySourceTarget]
  );

  const { isOpen: isOpenSlider, onClose: onCloseSlider, onOpen: openSlider } = useDisclosure();
  const openSliderTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const onOpenSlider = useCallback(() => {
    if (openSliderTimerRef.current) {
      clearTimeout(openSliderTimerRef.current);
    }

    openSliderTimerRef.current = setTimeout(() => {
      openSlider();
      openSliderTimerRef.current = undefined;
    }, 0);
  }, [openSlider]);

  useEffect(() => {
    return () => {
      if (openSliderTimerRef.current) {
        clearTimeout(openSliderTimerRef.current);
      }
    };
  }, []);

  // 未落库的乐观会话独立于 useScrollPagination，确保服务端分页的 offset 与 total 严格按落库记录推进。
  const [pendingState, setPendingState] = useState<{
    target: typeof historyTargetParams;
    items: ChatHistoryItemType[];
  }>(() => ({
    target: historyTargetParams,
    items: []
  }));
  const historyTargetParamsRef = useLatest(historyTargetParams);
  const pendingMissedPollsRef = useRef<Map<string, { count: number; firstMissedAt: number }>>(
    new Map()
  );
  const silentReloadScheduledRef = useRef(false);

  const fetchChatHistories = useCallback<
    (
      reqParams: Parameters<typeof getChatHistories>[0],
      cancelToken?: AbortController
    ) => ReturnType<typeof getChatHistories>
  >(
    async (reqParams, cancelToken) => {
      const requestTarget = historyTargetParamsRef.current;
      const res = await getChatHistories(reqParams);
      if (cancelToken?.signal.aborted || historyTargetParamsRef.current !== requestTarget) {
        return res;
      }

      const serverIds = new Set(res.list.map((item) => item.chatId));
      serverIds.forEach((id) => pendingMissedPollsRef.current.delete(id));

      const isFirstPage = (reqParams.offset ?? 0) === 0;
      setPendingState((prev) => {
        if (prev.target !== requestTarget || prev.items.length === 0) return prev;
        // 已进入服务端列表的条目自动毕业；首屏刷新后仅保留仍在生成中的未落库乐观会话。
        const nextItems = prev.items.filter(
          (item) =>
            !serverIds.has(item.chatId) &&
            (!isFirstPage || item.chatGenerateStatus === ChatGenerateStatusEnum.generating)
        );
        return nextItems.length === prev.items.length ? prev : { ...prev, items: nextItems };
      });

      return res;
    },
    [historyTargetParamsRef]
  );

  const {
    scrollProps,
    isLoading: isPaginationLoading,
    isInitialLoading,
    setData: setServerHistories,
    removeFromPage: removeHistories,
    refreshList: loadHistories,
    data: serverHistories
  } = useScrollPagination(fetchChatHistories, {
    params,
    // /chat without an appId is the app-picker entry. It still needs this
    // context for the picker UI, but must not query history with an empty ID.
    disabled,
    showErrorToast: false,
    showNoMoreTip: false
  });

  const serverHistoriesRef = useLatest(serverHistories);
  const loadHistoriesRef = useLatest(loadHistories);

  const scheduleSilentReload = useMemoizedFn(() => {
    if (silentReloadScheduledRef.current) return;
    silentReloadScheduledRef.current = true;
    queueMicrotask(() => {
      silentReloadScheduledRef.current = false;
      loadHistoriesRef.current?.({ silent: true });
    });
  });

  /** 同步会话运行状态：已落库项原位更新，未落库新会话写入乐观层并在首次完成时静默重拉首屏。 */
  const syncHistoryStatus = useMemoizedFn(
    ({
      appId: targetAppId,
      chatId: targetChatId,
      status,
      hasBeenRead,
      title,
      fallbackTitle = ''
    }: SyncHistoryStatusParams) => {
      if (!targetAppId || !targetChatId) return;
      const nextHasBeenRead = hasBeenRead ?? status !== ChatGenerateStatusEnum.generating;

      const existsInServer = (serverHistoriesRef.current ?? []).some(
        (item) => item.chatId === targetChatId && item.appId === targetAppId
      );
      if (existsInServer) {
        setServerHistories((prev) =>
          prev.map((item) =>
            item.chatId === targetChatId && item.appId === targetAppId
              ? {
                  ...item,
                  ...(title ? { title } : {}),
                  chatGenerateStatus: status,
                  updateTime: new Date(),
                  ...(hasBeenRead !== undefined ? { hasBeenRead } : {})
                }
              : item
          )
        );
        return;
      }

      setPendingState((prev) => {
        const scoped = prev.target === historyTargetParams ? prev.items : [];
        const existingIndex = scoped.findIndex(
          (item) => item.chatId === targetChatId && item.appId === targetAppId
        );
        const nextItems =
          existingIndex === -1
            ? [
                {
                  chatId: targetChatId,
                  appId: targetAppId,
                  title: title || fallbackTitle,
                  customTitle: '',
                  top: false,
                  updateTime: new Date(),
                  chatGenerateStatus: status,
                  hasBeenRead: nextHasBeenRead
                },
                ...scoped
              ]
            : scoped.map((item, index) =>
                index === existingIndex
                  ? {
                      ...item,
                      ...(title ? { title } : {}),
                      chatGenerateStatus: status,
                      updateTime: new Date(),
                      ...(hasBeenRead !== undefined ? { hasBeenRead } : {})
                    }
                  : item
              );
        return { target: historyTargetParams, items: nextItems };
      });

      if (status !== ChatGenerateStatusEnum.generating) {
        pendingMissedPollsRef.current.delete(targetChatId);
        scheduleSilentReload();
      }
    }
  );

  const pendingHistories = useMemo(
    () => (pendingState.target === historyTargetParams ? pendingState.items : []),
    [pendingState, historyTargetParams]
  );
  const pendingHistoriesRef = useLatest(pendingHistories);
  const mergedHistories = useMemo(() => {
    if (pendingHistories.length === 0) return serverHistories;
    const serverIds = new Set(serverHistories.map((item) => item.chatId));
    const unpersistedPending = pendingHistories.filter((item) => !serverIds.has(item.chatId));
    return unpersistedPending.length > 0
      ? [...unpersistedPending, ...serverHistories]
      : serverHistories;
  }, [pendingHistories, serverHistories]);
  const displayHistories = useMemo(
    () => mergedHistories.map(normalizeHistoryTitle),
    [mergedHistories]
  );
  const historiesRef = useLatest(displayHistories);

  const onChangeChatId = useMemoizedFn((changeChatId = getNanoid(24), forbid = false) => {
    const markRead = (list: ChatHistoryItemType[]) =>
      list.map((item) =>
        item.chatId === changeChatId
          ? {
              ...item,
              hasBeenRead:
                item.chatGenerateStatus === ChatGenerateStatusEnum.generating ? false : true
            }
          : item
      );

    setServerHistories(markRead);
    setPendingState((prev) =>
      prev.target === historyTargetParams && prev.items.some((i) => i.chatId === changeChatId)
        ? { ...prev, items: markRead(prev.items) }
        : prev
    );

    if (chatId !== changeChatId) {
      forbidLoadChat.current = forbid;
      setChatId(changeChatId);
    }
    onCloseSlider();
  });

  const onChangeAppId = useCallback(
    (appId: string) => {
      router.replace({
        query: {
          ...router.query,
          appId
        }
      });
      onCloseSlider();
    },
    [onCloseSlider, router]
  );

  const { runAsync: onUpdateHistory } = useRequest(
    (data: UpdateHistoryParams) =>
      putChatHistory({
        ...historyTargetParams,
        ...data
      }),
    {
      onBefore(params) {
        const { chatId, top, customTitle } = params[0];

        setServerHistories((histories) => {
          const updatedHistories = histories.map((history) => {
            if (history.chatId === chatId) {
              return {
                ...history,
                customTitle: customTitle !== undefined ? customTitle : history.customTitle,
                top: top !== undefined ? top : history.top
              };
            }
            return history;
          });

          return top !== undefined
            ? updatedHistories.sort((a, b) => (b.top ? 1 : 0) - (a.top ? 1 : 0))
            : updatedHistories;
        });
      },
      refreshDeps: [historyTargetParams],
      errorToast: undefined
    }
  );

  const { runAsync: onDelHistory, loading: isDeletingHistory } = useRequest(
    async (chatId: string) => {
      // 删除请求完成时可能已切换成员或应用，草稿必须清理发起请求时的身份。
      const identity = tmbId && historyAppId ? { tmbId, appId: historyAppId, chatId } : undefined;
      const result = await delChatHistoryById({
        ...historyTargetParams,
        chatId
      });
      if (identity) removeChatInputDraft({ identity });
      return result;
    },
    {
      onSuccess(data, params) {
        const chatId = params[0];
        removeHistories((rows) => rows.filter((i) => i.chatId !== chatId));
        setPendingState((prev) =>
          prev.target === historyTargetParams && prev.items.some((i) => i.chatId === chatId)
            ? { ...prev, items: prev.items.filter((i) => i.chatId !== chatId) }
            : prev
        );
        pendingMissedPollsRef.current.delete(chatId);
      },
      refreshDeps: [historyTargetParams]
    }
  );

  // 站内切换复用同一个 Provider。草稿按发起身份清理，界面只接收当前目标的结果。
  const isCurrentHistoryTarget = ({
    target,
    memberId
  }: {
    target: typeof historyTargetParams;
    memberId: typeof tmbId;
  }) => target === historyTargetParamsRef.current && memberId === tmbId;
  const { runAsync: clearHistories, loading: isClearingHistory } = useRequest(
    async ({
      target,
      memberId,
      appId
    }: {
      target: typeof historyTargetParams;
      memberId: typeof tmbId;
      appId: typeof historyAppId;
    }) => {
      const result = await delClearChatHistories(target);
      if (memberId && appId) clearChatInputDrafts({ tmbId: memberId, appId });
      return result;
    },
    {
      onSuccess(_, [scope]) {
        if (!isCurrentHistoryTarget(scope)) return;
        removeHistories('all');
        setPendingState({ target: historyTargetParams, items: [] });
        pendingMissedPollsRef.current.clear();
      },
      onFinally([scope]) {
        if (isCurrentHistoryTarget(scope)) onChangeChatId();
      }
    }
  );
  const onClearHistories = useMemoizedFn(() =>
    clearHistories({ target: historyTargetParams, memberId: tmbId, appId: historyAppId })
  );

  const onUpdateHistoryTitle = useCallback(
    ({ chatId, newTitle }: { chatId: string; newTitle: string }) => {
      const { appId: currentAppId, chatId: currentChatId } = useChatStore.getState();
      if (currentAppId !== historyAppId || chatId !== currentChatId) return;

      const existsInServer = (serverHistoriesRef.current ?? []).some(
        (item) => item.chatId === chatId
      );
      if (existsInServer) {
        setServerHistories((state) =>
          upsertHistoryTitle({
            histories: state,
            appId: historyAppId,
            chatId,
            title: newTitle
          })
        );
      } else {
        setPendingState((prev) => {
          const scoped = prev.target === historyTargetParams ? prev.items : [];
          return {
            target: historyTargetParams,
            items: upsertHistoryTitle({
              histories: scoped,
              appId: historyAppId,
              chatId,
              title: newTitle
            })
          };
        });
      }
      loadHistories({ silent: true });
    },
    [historyAppId, historyTargetParams, loadHistories, serverHistoriesRef, setServerHistories]
  );

  const historyChatIdsKey = useMemo(
    () => displayHistories.map((h) => h.chatId).join(','),
    [displayHistories]
  );
  const prevHistoryAppIdRef = useRef<string | null>(null);
  const pendingAppChatRestoreRef = useRef(false);

  /** 切换应用后，若当前 chatId 无效则恢复该应用上次会话或最近一条历史 */
  useEffect(() => {
    if (prevHistoryAppIdRef.current === null) {
      prevHistoryAppIdRef.current = historyAppId;
      return;
    }
    if (prevHistoryAppIdRef.current !== historyAppId) {
      pendingAppChatRestoreRef.current = true;
      prevHistoryAppIdRef.current = historyAppId;
    }
  }, [historyAppId]);

  useEffect(() => {
    if (!pendingAppChatRestoreRef.current || isPaginationLoading || !historyAppId) return;

    pendingAppChatRestoreRef.current = false;

    const { chatId: currentChatId } = useChatStore.getState();
    const scopedHistories = displayHistories.filter((item) => item.appId === historyAppId);

    if (scopedHistories.some((item) => item.chatId === currentChatId)) {
      return;
    }

    if (scopedHistories.length > 0) {
      // 跨应用恢复历史时必须重新拉 init，否则 chatBoxData 会停留在上一个应用。
      onChangeChatId(scopedHistories[0].chatId);
    }
  }, [historyAppId, displayHistories, isPaginationLoading, onChangeChatId]);

  /** 列表存在运行中会话时持续轮询；全部空闲且没有失败重试时只做单次刷新。 */
  const hasGeneratingInSidebar = useMemo(
    () => displayHistories.some((h) => h.chatGenerateStatus === ChatGenerateStatusEnum.generating),
    [displayHistories]
  );
  const statusPollingNeedsRetry = useRef(false);

  useEffect(() => {
    statusPollingNeedsRetry.current = false;
    pendingMissedPollsRef.current.clear();
  }, [historyTargetParams]);

  const hasOutLinkTarget = Boolean(
    historyOutLinkAuthData?.shareId && historyOutLinkAuthData?.outLinkUid
  );

  // 轮询同步侧栏 chatGenerateStatus / hasBeenRead（以服务端为准）。
  // 运行中或上一轮请求失败时继续重试；成功确认全部空闲后停止，切回标签页仍单次刷新。
  useEffect(() => {
    if (
      disabled ||
      (!historyAppId && !historySkillId && !hasOutLinkTarget) ||
      !(historiesRef.current?.length ?? 0)
    ) {
      return;
    }

    let polling = false;
    let disposed = false;
    let timer: number | undefined;

    /** 请求失败保留原状态并继续重试；初始空闲列表的首次请求失败也要能启动定时器。 */
    const syncPollingTimer = () => {
      if (disposed) return;
      if (hasGeneratingInSidebar || statusPollingNeedsRetry.current) {
        timer ??= window.setInterval(() => {
          if (document.visibilityState === 'visible') poll();
        }, 5000);
      } else if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };

    const poll = async () => {
      // 分批读取未结束时不叠加下一轮；切换资源后忽略旧请求返回的状态。
      if (polling || disposed) return;
      polling = true;
      try {
        const currentHistories = historiesRef.current ?? [];
        const chatIds = currentHistories.map((h) => h.chatId);
        const res = await getChatHistoryStatus({ ...historyTargetParams, chatIds });
        if (disposed) return;
        statusPollingNeedsRetry.current = false;
        const map = new Map(res.list.map((item) => [item.chatId, item]));
        const expiredPendingIds = new Set<string>();
        map.forEach((_status, id) => pendingMissedPollsRef.current.delete(id));
        const now = Date.now();
        (pendingHistoriesRef.current ?? []).forEach((item) => {
          if (item.chatGenerateStatus !== ChatGenerateStatusEnum.generating) return;
          if (map.has(item.chatId)) return;
          const prevMiss = pendingMissedPollsRef.current.get(item.chatId);
          const count = (prevMiss?.count ?? 0) + 1;
          const firstMissedAt = prevMiss?.firstMissedAt ?? now;
          // 连续多轮且持续超过最短窗口均未落库（如切走后入口审核拦截），清理孤立乐观项避免无限轮询。
          if (count >= PENDING_EXPIRE_MIN_POLLS && now - firstMissedAt >= PENDING_EXPIRE_MIN_MS) {
            pendingMissedPollsRef.current.delete(item.chatId);
            expiredPendingIds.add(item.chatId);
          } else {
            pendingMissedPollsRef.current.set(item.chatId, { count, firstMissedAt });
          }
        });
        const hasCompletedGenerating = currentHistories.some((item) => {
          if (item.chatGenerateStatus !== ChatGenerateStatusEnum.generating) return false;
          const status = map.get(item.chatId);
          return (
            status !== undefined &&
            (status.chatGenerateStatus ?? item.chatGenerateStatus) !==
              ChatGenerateStatusEnum.generating
          );
        });
        const applyStatus = (item: ChatHistoryItemType) => {
          const status = map.get(item.chatId);
          if (!status) return item;
          const nextGen = status.chatGenerateStatus ?? item.chatGenerateStatus;
          return {
            ...item,
            chatGenerateStatus: nextGen,
            hasBeenRead:
              nextGen === ChatGenerateStatusEnum.generating
                ? false
                : (status.hasBeenRead ?? item.hasBeenRead),
            updateTime: status.updateTime ?? item.updateTime
          };
        };

        if ((serverHistoriesRef.current ?? []).some((item) => map.has(item.chatId))) {
          setServerHistories((prev) => prev.map(applyStatus));
        }
        if ((pendingHistoriesRef.current ?? []).length > 0) {
          setPendingState((prev) => {
            if (prev.target !== historyTargetParams || prev.items.length === 0) return prev;
            const nextItems = prev.items
              .filter((item) => !expiredPendingIds.has(item.chatId))
              .map(applyStatus);
            return { ...prev, items: nextItems };
          });
        }
        if (hasCompletedGenerating) {
          // 后台生成完成后静默刷新首屏历史，补齐服务端落库的真实标题与排序。
          loadHistoriesRef.current?.({ silent: true });
        }
      } catch {
        if (disposed) return;
        // 请求失败无法确认最新状态，静默保留整轮快照，等待下一次成功读取后再更新。
        statusPollingNeedsRetry.current = true;
      } finally {
        polling = false;
        syncPollingTimer();
      }
    };

    poll();

    const onVisibility = () => {
      if (document.visibilityState === 'visible') poll();
    };
    document.addEventListener('visibilitychange', onVisibility);

    syncPollingTimer();

    return () => {
      disposed = true;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [
    disabled,
    historyAppId,
    historySkillId,
    hasOutLinkTarget,
    historyTargetParams,
    historyChatIdsKey,
    hasGeneratingInSidebar,
    historiesRef,
    loadHistoriesRef,
    pendingHistoriesRef,
    serverHistoriesRef,
    setServerHistories
  ]);

  const isLoading = isDeletingHistory || isClearingHistory || isPaginationLoading;

  const contextValue = useMemo(
    () => ({
      onUpdateHistory,
      onDelHistory,
      onClearHistories,
      isOpenSlider,
      onCloseSlider,
      onOpenSlider,
      forbidLoadChat,
      onChangeChatId,
      onChangeAppId,
      isLoading,
      isInitialLoading,
      syncHistoryStatus,
      scrollProps,
      loadHistories,
      histories: displayHistories,
      onUpdateHistoryTitle
    }),
    [
      scrollProps,
      displayHistories,
      isLoading,
      isInitialLoading,
      isOpenSlider,
      loadHistories,
      onChangeAppId,
      onChangeChatId,
      onClearHistories,
      onCloseSlider,
      onDelHistory,
      onOpenSlider,
      onUpdateHistory,
      onUpdateHistoryTitle,
      syncHistoryStatus
    ]
  );
  return <ChatContext.Provider value={contextValue}>{children}</ChatContext.Provider>;
};

export default ChatContextProvider;
