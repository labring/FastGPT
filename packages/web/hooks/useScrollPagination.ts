import { useEffect, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import {
  useCreation,
  useMemoizedFn,
  useThrottleFn,
  useDebounceFn,
  useIsomorphicLayoutEffect
} from 'ahooks';
import {
  PaginationDefaultPageSize,
  PaginationPageSizeLimit,
  type OffsetPaginationParams,
  type OffsetPaginationResponse,
  type CursorPaginationParams,
  type CursorPaginationResponse
} from '@fastgpt/global/openapi/api';
import {
  usePaginatedRequest,
  useSyncState,
  withRequestAbortController
} from './usePaginatedRequest';
import { useMemoEnhance } from './useMemoEnhance';

type OffsetPage<T> = OffsetPaginationResponse<T> & { replace?: boolean };

type RefreshTiming =
  | { debounceWait?: number; throttleWait?: never }
  | { throttleWait?: number; debounceWait?: never };

type CommonScrollOptions<P, T, R> = RefreshTiming & {
  params?: P;
  pageSize?: number;
  refreshDeps?: unknown[];
  disabled?: boolean;
  manual?: boolean;
  showErrorToast?: boolean;
  showNoMoreTip?: boolean;
  showPaginationTip?: boolean;
  EmptyTip?: ReactNode;
  onSuccess?: (response: R, meta: { init: boolean; hasMore: boolean }) => void;
  refreshByIds?: {
    getId: (item: T) => string;
    api: (ids: string[], controller: AbortController) => Promise<T[]>;
  };
};

type OffsetScrollOptions<P, T, R> = CommonScrollOptions<P, T, R> & {
  mode?: 'offset';
  initialPage?: OffsetPaginationResponse<T>;
};

type CursorScrollOptions<P, T, R> = CommonScrollOptions<P, T, R> & {
  mode: 'cursor';
  initialPage?: never;
};

type RefreshListOptions = {
  silent?: boolean;
  keepPages?: boolean;
  ids?: string[];
};

export function useScrollPagination<P, T, R extends OffsetPage<T> = OffsetPage<T>>(
  api: (
    params: P & OffsetPaginationParams,
    controller: AbortController
  ) => Promise<R & { list: T[] }>,
  options?: OffsetScrollOptions<P, T, R>
): ReturnType<typeof useScrollPaginationImpl<P, T, never, R>>;

export function useScrollPagination<
  P,
  T,
  C,
  R extends CursorPaginationResponse<T, C> = CursorPaginationResponse<T, C>
>(
  api: (
    params: P & CursorPaginationParams<C>,
    controller: AbortController
  ) => Promise<R & { list: T[]; nextCursor?: C }>,
  options: CursorScrollOptions<P, T, R>
): ReturnType<typeof useScrollPaginationImpl<P, T, C, R>>;

/** 服务端已消费的位置独立于展示数组。只在完整接收当前页后推进。 */
export function useScrollPagination<P, T, C = never, R = any>(
  api: (params: any, controller: AbortController) => Promise<R>,
  options: OffsetScrollOptions<P, T, R> | CursorScrollOptions<P, T, R> = {}
) {
  return useScrollPaginationImpl<P, T, C, R>(api, options);
}

function useScrollPaginationImpl<P, T, C, R>(
  api: (params: any, controller: AbortController) => Promise<any>,
  {
    params,
    pageSize,
    refreshDeps = [],
    disabled = false,
    manual = false,
    showErrorToast = true,
    showNoMoreTip = true,
    showPaginationTip = true,
    EmptyTip,
    refreshByIds,
    throttleWait,
    debounceWait,
    initialPage,
    mode = 'offset',
    onSuccess
  }: CommonScrollOptions<P, T, R> & {
    mode?: 'offset' | 'cursor';
    initialPage?: OffsetPaginationResponse<T>;
  } = {}
) {
  const list = usePaginatedRequest(showErrorToast);
  const local = usePaginatedRequest(showErrorToast);
  const [data, setData, getData] = useSyncState<T[]>(initialPage?.list ?? []);
  const [response, setResponse] = useState<R>();
  const [total, setTotalState, getTotal] = useSyncState<number>(initialPage?.total ?? 0);
  const consumedOffsetRef = useRef(initialPage?.list.length ?? 0);
  const requestedEndRef = useRef(0);
  const nextCursorRef = useRef<C>();
  const [hasMore, setHasMore, getHasMore] = useSyncState<boolean>(
    (initialPage?.list.length ?? 0) < (initialPage?.total ?? 0)
  );
  const setTotal = useMemoizedFn((next: SetStateAction<number>) => {
    const value = setTotalState(next);
    setHasMore(consumedOffsetRef.current < value);
  });
  const [loaded, setLoaded] = useState(!!initialPage);
  const generation = useRef(0);
  const pendingIds = useRef(new Set<string>());
  const localRequest = useRef<Promise<void>>();
  const retryInit = useRef<{ silent: boolean; keepPages: boolean }>();
  const listRequest = useRef<Promise<unknown>>();
  const reset = useMemoizedFn(() => {
    generation.current++;
    requestedEndRef.current = 0;
    local.reset();
    pendingIds.current.clear();
    localRequest.current = undefined;
    listRequest.current = undefined;
    list.reset();
  });
  useEffect(
    () => () => {
      generation.current++;
    },
    []
  );

  const clearPage = useMemoizedFn(() => {
    setLoaded(false);
    setData([]);
    setResponse(undefined);
    consumedOffsetRef.current = 0;
    nextCursorRef.current = undefined;
    setTotal(0);
  });

  const fetchPage = useMemoizedFn(
    async ({
      init = false,
      silent = false,
      keepPages = false
    }: { init?: boolean; silent?: boolean; keepPages?: boolean } = {}) => {
      if (disabled) return;
      if (init) {
        const target = keepPages ? Math.max(consumedOffsetRef.current, requestedEndRef.current) : 0;
        reset();
        requestedEndRef.current = target;
        retryInit.current = { silent, keepPages };
        if (!silent && !keepPages) clearPage();
      } else {
        const version = generation.current;
        while (localRequest.current) {
          await localRequest.current;
          if (version !== generation.current) return;
        }
        if (!getHasMore()) return;
        // 触底要求读到下一页的首条。重排刷新从头重查时也要覆盖它，重复触底不累加。
        if (mode === 'offset' && (!list.active.current || retryInit.current?.keepPages)) {
          requestedEndRef.current = consumedOffsetRef.current + 1;
        }
        if (list.active.current) return;
      }
      const offset = init ? 0 : consumedOffsetRef.current;
      const cursor = init ? undefined : nextCursorRef.current;
      const request = list.run(
        async (controller) => {
          if (mode === 'offset') {
            const resolvedPageSize = pageSize ?? PaginationDefaultPageSize;
            const read = (start: number) =>
              withRequestAbortController(controller, () =>
                api(
                  Object.assign({}, params, { offset: start, pageSize: resolvedPageSize }),
                  controller
                )
              );
            let result = await read(offset);
            // 重新聚焦后按原始位置复核已加载范围，所有页成功后一起提交。
            while (
              !controller.signal.aborted &&
              !result.replace &&
              result.list.length &&
              keepPages &&
              result.list.length < Math.min(requestedEndRef.current, result.total)
            ) {
              const next = await read(result.list.length);
              if (!next.list.length) break;
              result = { ...next, list: [...result.list, ...next.list] };
            }
            return { mode: 'offset' as const, result };
          }
          const cursorParams = Object.assign(
            {},
            params,
            pageSize !== undefined ? { pageSize } : undefined,
            cursor !== undefined && cursor !== null ? { cursor } : undefined
          );
          const result = await withRequestAbortController(controller, () =>
            api(cursorParams, controller)
          );
          return { mode: 'cursor' as const, result };
        },
        {
          initial: init,
          silent,
          onSuccess: (page) => {
            const rows = page.result.list;
            if (!Array.isArray(rows)) throw new Error('Invalid pagination list');
            const replace = init || (page.mode === 'offset' && page.result.replace);
            if (page.mode === 'offset') {
              requestedEndRef.current = 0;
              consumedOffsetRef.current = (replace ? 0 : offset) + rows.length;
              setTotal(page.result.total);
              if (!rows.length) setHasMore(false);
            } else {
              nextCursorRef.current = page.result.nextCursor;
              setHasMore(page.result.nextCursor !== undefined && page.result.nextCursor !== null);
            }
            setResponse(page.result as R);
            setData(replace ? rows : [...getData(), ...rows]);
            retryInit.current = undefined;
            setLoaded(true);
            onSuccess?.(page.result as R, { init, hasMore: getHasMore() });
          }
        }
      );
      listRequest.current = request;
      try {
        const accepted = await request;
        return accepted ? { ...accepted.result, hasMore: getHasMore() } : undefined;
      } finally {
        if (listRequest.current === request) listRequest.current = undefined;
      }
    }
  );

  /** 保存期间合并 ID，等在途列表提交后分批读取，整批成功才原位更新。 */
  const refreshItems = useMemoizedFn(async (ids?: string[]) => {
    if (disabled || !refreshByIds) return;
    const { api: refreshApi, getId } = refreshByIds;
    (ids ?? getData().map(getId)).forEach((id) => pendingIds.current.add(id));
    const version = generation.current;
    while (localRequest.current) {
      await localRequest.current;
      if (version !== generation.current) return;
    }
    if (!pendingIds.current.size) return;
    const request = (async () => {
      if (listRequest.current) await listRequest.current;
      while (version === generation.current && pendingIds.current.size) {
        const batch = [...pendingIds.current];
        pendingIds.current.clear();
        await local.run(
          async (controller) => {
            const refreshed = new Map<string, T>();
            for (let start = 0; start < batch.length; start += PaginationPageSizeLimit) {
              const rows = await withRequestAbortController(controller, () =>
                refreshApi(batch.slice(start, start + PaginationPageSizeLimit), controller)
              );
              if (controller.signal.aborted) break;
              rows.forEach((item) => refreshed.set(getId(item), item));
            }
            return refreshed;
          },
          {
            onSuccess: (refreshed) => {
              const requested = new Set(batch);
              const current = getData();
              const updated = current.map((item) =>
                requested.has(getId(item)) ? (refreshed.get(getId(item)) ?? item) : item
              );
              if (updated.some((item, i) => item !== current[i])) setData(updated);
            }
          }
        );
      }
    })();
    localRequest.current = request;
    try {
      await request;
    } finally {
      if (localRequest.current === request) localRequest.current = undefined;
    }
  });

  const refreshList = useMemoizedFn(
    ({ silent = false, keepPages = false, ids }: RefreshListOptions = {}) => {
      if (ids?.length) return refreshItems(ids);
      return fetchPage({ init: true, silent, keepPages });
    }
  );
  const loadMore = useMemoizedFn(() => fetchPage());
  const retry = useMemoizedFn(() =>
    retryInit.current ? refreshList(retryInit.current) : loadMore()
  );

  // 删除完成时只扣减当前结果中实际移除的行。清空全部时还要扣除未加载的记录。
  const removeFromPage = useMemoizedFn((update: ((rows: T[]) => T[]) | 'all') => {
    const current = getData();
    const next = update === 'all' ? [] : update(current);
    const removed = current.length - next.length;
    if (update === 'all' || removed > 0) {
      reset();
      if (mode === 'offset') {
        consumedOffsetRef.current =
          update === 'all' ? 0 : Math.max(0, consumedOffsetRef.current - removed);
        setTotal(update === 'all' ? 0 : Math.max(0, getTotal() - removed));
      } else if (update === 'all') {
        // 局部删除不改变服务端游标，只有清空全部才终止续页。
        nextCursorRef.current = undefined;
        setHasMore(false);
      }
    }
    // 组内删除可能只更新行内容。未命中时保留列表引用，避免中断当前结果的后台刷新。
    if (removed || next.some((row, index) => row !== current[index])) setData(next);
    return { data: next, total: getTotal() };
  });

  const stableParams = useMemoEnhance(() => params, [params]);
  const query = useCreation(() => ({}), [stableParams, ...refreshDeps]);
  const throttled = useThrottleFn(() => void refreshList(), { wait: throttleWait });
  const debounced = useDebounceFn(() => void refreshList(), { wait: debounceWait });
  const firstQuery = useRef(query);
  const reload = useMemoizedFn(() => {
    // 手动分页保留挂载时传入的首批数据。换查询或禁用时先清理，再等待触发。
    const auto = !manual && !disabled;
    if (auto && !debounceWait && !throttleWait) return void refreshList();
    if (!auto) {
      throttled.cancel();
      debounced.cancel();
      if (!disabled && firstQuery.current === query) return;
    }
    reset();
    clearPage();
    retryInit.current = undefined;
    if (!auto) return;
    if (debounceWait) debounced.run();
    else throttled.run();
  });
  useIsomorphicLayoutEffect(() => {
    reload();
  }, [reload, query, disabled, manual]);

  const { isInitialLoading, isLoading, error } = list;
  const isLoadingMore = isLoading && !isInitialLoading;
  const isEmpty = !error && loaded && !data.length && !hasMore && !isLoading;
  const scrollProps = {
    disabled,
    hasMore,
    isInitialLoading,
    isLoadingMore,
    error,
    isEmpty,
    loadMore,
    retry,
    showNoMoreTip,
    showPaginationTip,
    EmptyTip
  };
  return {
    data,
    response,
    setData,
    total,
    setTotal,
    hasMore,
    isEmpty,
    isLoading,
    isInitialLoading,
    isLoadingMore,
    error,
    refreshError: local.error,
    refreshList,
    loadMore,
    refreshItems,
    removeFromPage,
    reset,
    scrollProps
  };
}
