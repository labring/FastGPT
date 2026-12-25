import { useEffect, useRef, useState, useLayoutEffect, useMemo } from 'react';
import { useMemoizedFn } from 'ahooks';
import {
  PaginationDefaultPageSize,
  type LinkedPaginationParams,
  type LinkedPaginationResponse
} from '@fastgpt/global/openapi/api';
import { usePaginatedRequest, withRequestAbortController } from './usePaginatedRequest';

/** 初始窗口拥有两个游标。续页只更新本方向，另一侧的响应标记没有含义。 */
export function useLinkedScroll<
  T,
  C,
  R extends LinkedPaginationResponse<T, C> = LinkedPaginationResponse<T, C>
>(
  api: (
    position: LinkedPaginationParams<C>,
    controller: AbortController
  ) => Promise<R & { list: T[]; prevCursor: C | null; nextCursor: C | null }>,
  {
    queryKey,
    pageSize = PaginationDefaultPageSize,
    currentId,
    initialCursor,
    getItemId,
    getScrollTarget,
    defaultScroll = 'top',
    enablePagination = true,
    showPrevLoading = true,
    showErrorToast = true,
    onSuccess
  }: {
    queryKey: unknown;
    pageSize?: number;
    currentId?: string;
    initialCursor?: C;
    getItemId: (item: T) => string;
    getScrollTarget?: (element: HTMLElement) => HTMLElement;
    defaultScroll?: 'top' | 'bottom';
    enablePagination?: boolean;
    showPrevLoading?: boolean;
    showErrorToast?: boolean;
    onSuccess?: (response: R, meta: { direction: 'initial' | 'prev' | 'next' }) => void;
  }
) {
  const initial = usePaginatedRequest(showErrorToast);
  const prev = usePaginatedRequest(showErrorToast);
  const next = usePaginatedRequest(showErrorToast);
  const [dataList, setDataList] = useState<T[]>([]);
  const [response, setResponse] = useState<R>();
  const [prevCursor, setPrev] = useState<C | null>(null);
  const [nextCursor, setNext] = useState<C | null>(null);
  const itemRefs = useRef(new Map<string, HTMLElement | null>());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const locate = useRef(false);
  const frame = useRef<number>();
  const compensation = useRef<{ node?: HTMLElement; top: number; height: number }>();
  const cancelScroll = useMemoizedFn(() => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    locate.current = false;
    compensation.current = undefined;
  });
  useEffect(() => cancelScroll, [cancelScroll]);

  const scrollToItem = useMemoizedFn((id?: string) => {
    const item =
      id === undefined
        ? defaultScroll === 'top'
          ? dataList[0]
          : dataList.at(-1)
        : dataList.find((item) => getItemId(item) === id);
    if (!item) return;
    const key = getItemId(item);
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    const scroll = () => {
      const node = itemRefs.current.get(key);
      const container = containerRef.current;
      if (!node || !container) return false;
      const target = getScrollTarget?.(node) ?? node;
      container.scrollTo({
        top:
          container.scrollTop +
          target.getBoundingClientRect().top -
          container.getBoundingClientRect().top
      });
      return true;
    };
    if (!scroll()) frame.current = requestAnimationFrame(scroll);
  });
  const resetPages = useMemoizedFn(() => {
    cancelScroll();
    prev.reset();
    next.reset();
  });
  const commit = useMemoizedFn((page: LinkedPaginationResponse<T, C>) => {
    setPrev(page.prevCursor);
    setNext(page.nextCursor);
    setDataList(page.list);
  });
  const replaceDataList = useMemoizedFn((page: LinkedPaginationResponse<T, C>) => {
    initial.reset();
    resetPages();
    commit(page);
  });
  const loadInitData = useMemoizedFn(
    ({
      refresh = false,
      scrollWhenFinish = true
    }: { refresh?: boolean; scrollWhenFinish?: boolean } = {}) => {
      if (!refresh && currentId && dataList.some((item) => getItemId(item) === currentId)) {
        initial.reset();
        scrollToItem(currentId);
        return Promise.resolve(undefined);
      }
      resetPages();
      return initial.run(
        (controller) =>
          withRequestAbortController(controller, () =>
            api({ direction: 'initial', pageSize, cursor: initialCursor }, controller)
          ),
        {
          initial: true,
          onSuccess: (page) => {
            locate.current = scrollWhenFinish;
            setResponse(page);
            commit(page);
            onSuccess?.(page, { direction: 'initial' });
          }
        }
      );
    }
  );
  const previousQuery = useRef(queryKey);
  useEffect(() => {
    const changed = previousQuery.current !== queryKey;
    previousQuery.current = queryKey;
    if (changed) {
      itemRefs.current.clear();
      setResponse(undefined);
      commit({ list: [], prevCursor: null, nextCursor: null });
    }
    void loadInitData({ refresh: changed });
  }, [queryKey, currentId, initialCursor, pageSize, loadInitData, commit]);

  // 顶部提示会推开首项，在请求开始前测量。跟踪原节点可排除并发向后追加的高度。
  const captureAnchor = () => {
    const height = containerRef.current?.scrollHeight ?? 0;
    const node = itemRefs.current.get(getItemId(dataList[0]));
    return node?.getClientRects().length
      ? { node, top: node.getBoundingClientRect().top, height }
      : { height, top: 0 };
  };

  const load = useMemoizedFn((direction: 'prev' | 'next') => {
    const before = direction === 'prev';
    const request = before ? prev : next;
    const cursor = before ? prevCursor : nextCursor;
    if (!enablePagination || cursor === null || initial.active.current || request.active.current)
      return;
    const anchor = before && dataList.length ? captureAnchor() : undefined;
    return request.run(
      (controller) =>
        withRequestAbortController(controller, () =>
          api({ pageSize, direction, cursor }, controller)
        ),
      {
        onSuccess: (page) => {
          setResponse(page);
          if (before) setPrev(page.prevCursor);
          else setNext(page.nextCursor);
          onSuccess?.(page, { direction });
          if (!page.list.length) return;
          if (anchor) compensation.current = anchor;
          setDataList((rows) => (before ? [...page.list, ...rows] : [...rows, ...page.list]));
        }
      }
    );
  });
  useLayoutEffect(() => {
    if (locate.current) {
      locate.current = false;
      scrollToItem(currentId);
    }
  }, [dataList, currentId, scrollToItem]);

  const restoreAnchor = useMemoizedFn(() => {
    const anchor = compensation.current;
    const container = containerRef.current;
    if (!anchor || !container) return;
    compensation.current = undefined;
    container.scrollTop += anchor.node?.isConnected
      ? anchor.node.getBoundingClientRect().top - anchor.top
      : container.scrollHeight - anchor.height;
  });
  const hasMorePrev = prevCursor !== null;
  const hasMoreNext = nextCursor !== null;
  const isLoadingMore = prev.isLoading || next.isLoading;
  const scrollProps = useMemo(
    () => ({
      disabled: !enablePagination,
      isInitialLoading: initial.isLoading,
      error: initial.error,
      retry: loadInitData,
      linked: {
        containerRef,
        restoreAnchor,
        showPrevLoading,
        prev: {
          hasMore: hasMorePrev,
          loading: prev.isLoading,
          error: prev.error,
          load: () => load('prev')
        },
        next: {
          hasMore: hasMoreNext,
          loading: next.isLoading,
          error: next.error,
          load: () => load('next')
        }
      }
    }),
    [
      enablePagination,
      initial.isLoading,
      initial.error,
      loadInitData,
      restoreAnchor,
      showPrevLoading,
      hasMorePrev,
      hasMoreNext,
      prev.isLoading,
      prev.error,
      next.isLoading,
      next.error,
      load
    ]
  );
  return {
    dataList,
    response,
    setDataList,
    replaceDataList,
    prevCursor,
    hasMorePrev,
    hasMoreNext,
    isInitialLoading: initial.isLoading,
    isLoadingMore,
    isLoading: initial.isLoading || isLoadingMore,
    loadInitData,
    itemRefs,
    scrollToItem,
    scrollProps
  };
}
