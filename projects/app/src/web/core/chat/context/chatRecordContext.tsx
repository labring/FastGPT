import { type ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import { useLinkedScroll } from '@fastgpt/web/hooks/useLinkedScroll';
import type { ScrollProps } from '@fastgpt/web/components/common/ScrollList';
import React, { type ReactNode, useState } from 'react';
import { createContext } from 'use-context-selector';
import { getChatRecords, getRecordPosition } from '../record/api';
import { ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { GetRecordsV2BodyRawSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { hasChatAuthTargetInput, type ChatAuthTargetInput } from '../utils';
import { useMemoizedFn } from 'ahooks';

type ChatRecordProviderParams = ChatAuthTargetInput & {
  chatId?: string;
  pageSize?: number | string;
} & Record<string, unknown>;

type ChatRecordContextType = {
  isLoadingRecords: boolean;
  isInitialLoadingRecords: boolean;
  chatRecords: ChatSiteItemType[];
  setChatRecords: React.Dispatch<React.SetStateAction<ChatSiteItemType[]>>;
  refreshChatRecords: () => Promise<ChatSiteItemType[]>;
  truncateChatRecords: (dataId: string) => Promise<ChatSiteItemType[]>;
  isChatRecordsLoaded: boolean;
  /** 最近一次成功完成列表加载的会话 ID，供插件详情按需懒加载校验归属、防跨会话错发请求。 */
  loadedChatId?: string;
  totalRecordsCount: number;
  scrollProps: ScrollProps;
  itemRefs: React.MutableRefObject<Map<string, HTMLElement | null>>;
};

export const ChatRecordContext = createContext<ChatRecordContextType>({
  isLoadingRecords: false,
  isInitialLoadingRecords: false,
  chatRecords: [],
  setChatRecords: function (_value: React.SetStateAction<ChatSiteItemType[]>): void {
    throw new Error('Function not implemented.');
  },
  refreshChatRecords: async () => [],
  truncateChatRecords: async () => [],
  isChatRecordsLoaded: false,
  loadedChatId: undefined,

  scrollProps: {},
  totalRecordsCount: 0,
  itemRefs: { current: new Map() }
});

/*
  具体对话记录的上下文
*/
const ChatRecordContextProvider = ({
  children,
  params,
  feedbackRecordId,
  showPrevLoading = true
}: {
  children: ReactNode;
  params: ChatRecordProviderParams;
  feedbackRecordId?: string;
  showPrevLoading?: boolean;
}) => {
  const [isChatRecordsLoaded, setIsChatRecordsLoaded] = useState(false);
  const [loadedChatId, setLoadedChatId] = useState<string | undefined>(undefined);
  const [totalRecordsCount, setTotalRecordsCount] = useState(0);
  const requestSeqRef = React.useRef(0);

  // 恢复待确认方案时对齐卡片顶部，避免分页列表的初始定位覆盖 ChatBox 的阅读起点。
  const getScrollTarget = useMemoizedFn(
    (element: HTMLElement) =>
      element.querySelector<HTMLElement>('[data-chat-scroll-anchor]') ?? element
  );
  const {
    dataList: chatRecords,
    setDataList: setChatRecords,
    replaceDataList,
    prevCursor,
    hasMorePrev,
    hasMoreNext,
    scrollProps,
    isLoading,
    isInitialLoading,
    itemRefs,
    loadInitData
  } = useLinkedScroll<ChatSiteItemType, string>(
    async (position, controller) => {
      const seq = ++requestSeqRef.current;
      const targetChatId = typeof params.chatId === 'string' ? params.chatId : undefined;
      if (!hasChatAuthTargetInput(params)) {
        setLoadedChatId(undefined);
        setTotalRecordsCount(0);
        return { list: [], prevCursor: null, nextCursor: null };
      }

      const data = GetRecordsV2BodyRawSchema.parse({
        responseDetailMode: 'preview',
        ...params,
        ...getRecordPosition(position)
      });
      if (position.direction === 'initial') {
        setIsChatRecordsLoaded(false);
        setLoadedChatId((prev) => (prev === targetChatId ? prev : undefined));
      }

      try {
        const res = await getChatRecords(data, controller);
        if (!controller.signal.aborted && seq === requestSeqRef.current) {
          setLoadedChatId(targetChatId);
          setTotalRecordsCount(res.total);
          if (position.direction === 'initial') setIsChatRecordsLoaded(true);
        }
        return {
          list: res.list.map(({ id: _deprecatedId, ...item }) => ({
            ...item,
            status: ChatStatusEnum.finish
          })),
          prevCursor: res.prevCursor,
          nextCursor: res.nextCursor,
          total: res.total
        };
      } catch (err) {
        if (!controller.signal.aborted && seq === requestSeqRef.current) {
          if (position.direction === 'initial') {
            setLoadedChatId(undefined);
            setIsChatRecordsLoaded(true);
          }
        }
        throw err;
      }
    },
    {
      queryKey: params,
      initialCursor: feedbackRecordId,
      currentId: feedbackRecordId,
      getItemId: (item) => item.dataId,
      defaultScroll: 'bottom',
      getScrollTarget,
      showErrorToast: false,
      showPrevLoading
    }
  );

  /** 重新加载最新记录窗口，并同步 useLinkedScroll 内部的分页锚点。 */
  const refreshChatRecords = useMemoizedFn(async () => {
    const response = await loadInitData({ refresh: true, scrollWhenFinish: false });
    return response?.list ?? [];
  });

  /**
   * 服务端删除成功后裁掉目标及后续记录，同时同步分页游标。
   * 当前窗口被删空且前面还有历史时，需要补回前文（包括 Ask/Preview）；非末尾窗口沿用刷新。
   */
  const truncateChatRecords = useMemoizedFn(async (dataId: string) => {
    const index = chatRecords.findIndex((item) => item.dataId === dataId);
    if (index < 0) throw new Error('Chat record not found');
    if (hasMoreNext || (index === 0 && hasMorePrev)) return refreshChatRecords();

    const history = chatRecords.slice(0, index);
    replaceDataList({ list: history, prevCursor, nextCursor: null });
    return history;
  });

  const contextValue = useMemoEnhance(() => {
    return {
      isLoadingRecords: isLoading,
      isInitialLoadingRecords: isInitialLoading,
      chatRecords,
      setChatRecords,
      refreshChatRecords,
      truncateChatRecords,
      scrollProps,
      isChatRecordsLoaded,
      loadedChatId,
      totalRecordsCount,
      itemRefs
    };
  }, [
    isLoading,
    isInitialLoading,
    chatRecords,
    setChatRecords,
    refreshChatRecords,
    truncateChatRecords,
    totalRecordsCount,
    scrollProps,
    isChatRecordsLoaded,
    loadedChatId
  ]);
  return <ChatRecordContext.Provider value={contextValue}>{children}</ChatRecordContext.Provider>;
};

export default ChatRecordContextProvider;
