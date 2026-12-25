import { useEffect, useRef, useState, type RefObject } from 'react';
import { useCreation, useMemoizedFn, useIsomorphicLayoutEffect } from 'ahooks';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import {
  PaginationDefaultPageSize,
  PaginationPageSizeLimit,
  type OffsetPaginationParams,
  type OffsetPaginationResponse
} from '@fastgpt/global/openapi/api';
import { usePaginatedRequest, withRequestAbortController } from './usePaginatedRequest';
import { useMemoEnhance } from './useMemoEnhance';

const scrollAncestorToTargetTop = ({
  scrollContainer,
  target
}: {
  scrollContainer: Element;
  target: HTMLElement;
}) => {
  const isDocScroller = scrollContainer === document.scrollingElement;
  const containerTop = isDocScroller ? 0 : scrollContainer.getBoundingClientRect().top;
  const paddingTop = isDocScroller
    ? 0
    : Number.parseFloat(window.getComputedStyle(scrollContainer).paddingTop || '0');
  const safePaddingTop = Number.isFinite(paddingTop) ? paddingTop : 0;
  const clientTop = isDocScroller ? 0 : scrollContainer.clientTop;
  const anchorScrollTop = Math.max(
    0,
    scrollContainer.scrollTop +
      (target.getBoundingClientRect().top - containerTop) -
      clientTop -
      safePaddingTop
  );

  // 仅向上回顶至目标区块顶部，避免用户在页面上方切换全局筛选时把视口向下拽到底部列表。
  if (scrollContainer.scrollTop > anchorScrollTop) {
    scrollContainer.scrollTop = anchorScrollTop;
  }
};

/**
 * 从分页内容区向上定位实际的纵向滚动容器并回到顶部。
 * - 调用方传入显式内容区块（scrollContainerRef）且滚动发生在祖先容器时，向上回到该区块顶部而非页面最顶；
 * - 内容区本身即滚动容器，或未指定区块（回退 paginationRef）时，将滚动容器归零。
 */
const scrollPaginationContentToTop = ({
  target,
  alignToTarget
}: {
  target?: HTMLElement | null;
  alignToTarget: boolean;
}) => {
  if (!target || typeof window === 'undefined') return;

  let currentElement: HTMLElement | null = target;
  while (currentElement) {
    const overflowY = window.getComputedStyle(currentElement).overflowY;
    const hasVerticalOverflow = currentElement.scrollHeight > currentElement.clientHeight + 1;

    if (['auto', 'scroll', 'overlay'].includes(overflowY) && hasVerticalOverflow) {
      if (alignToTarget && currentElement !== target) {
        scrollAncestorToTargetTop({ scrollContainer: currentElement, target });
      } else {
        currentElement.scrollTop = 0;
      }
      return;
    }
    currentElement = currentElement.parentElement;
  }

  if (document.scrollingElement) {
    if (alignToTarget && document.scrollingElement !== target) {
      scrollAncestorToTargetTop({ scrollContainer: document.scrollingElement, target });
    } else {
      document.scrollingElement.scrollTop = 0;
    }
  }
};

/** 只在最终页成功时一起提交列表、页码和 URL。 */
export function usePagination<
  P,
  T,
  R extends OffsetPaginationResponse<T> = OffsetPaginationResponse<T>
>(
  api: (
    data: P & OffsetPaginationParams,
    cancelToken?: AbortController
  ) => Promise<R & { list: T[] }>,
  {
    params,
    defaultPageSize = PaginationDefaultPageSize,
    pageSizeOptions = [10, 20, 50, 100],
    maxPageSize = PaginationPageSizeLimit,
    pageSizeCacheKey,
    storeToQuery = false,
    refreshDeps = [],
    autoRefresh = true,
    forceFirstPage = false,
    scrollContainerRef,
    pollingInterval,
    pollingWhenHidden,
    onSuccess,
    onChange,
    onError
  }: {
    params?: P;
    defaultPageSize?: number;
    pageSizeOptions?: number[];
    maxPageSize?: number;
    pageSizeCacheKey?: string;
    storeToQuery?: boolean;
    refreshDeps?: unknown[];
    /** 默认随 params 深比较与 refreshDeps 自动刷新；业务自行编排首页重查（如失败回退）时可设为 false。 */
    autoRefresh?: boolean;
    forceFirstPage?: boolean;
    scrollContainerRef?: RefObject<HTMLElement | null>;
    pollingInterval?: number;
    pollingWhenHidden?: boolean;
    onSuccess?: (response: R, meta: { pageNum: number; pageSize: number }) => void;
    onChange?: (page: number, size: number) => void;
    onError?: (reason: unknown, size: number) => void;
  } = {}
) {
  const router = useRouter();
  const { t } = useTranslation();
  const { run, active, isLoading, isInitialLoading, error } = usePaginatedRequest();
  const paginationRef = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<T[]>([]);
  const [response, setResponse] = useState<R>();
  const [total, setTotal] = useState(0);
  const rawPage = Number(router.query.page);
  const queryPage = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const [pageNum, setPageNum] = useState(queryPage);
  const validSize = (size: number) => Number.isInteger(size) && size > 0 && size <= maxPageSize;
  if (!validSize(defaultPageSize) || !pageSizeOptions.every(validSize))
    throw new RangeError('Invalid pagination page size');
  const pageSizeStorageKey = pageSizeCacheKey
    ? `fastgpt:pagination:page-size:${pageSizeCacheKey}`
    : undefined;
  const [pageSize, setPageSize] = useState(() => {
    if (!pageSizeStorageKey || typeof window === 'undefined') return defaultPageSize;

    try {
      const cachedPageSize = Number(window.localStorage.getItem(pageSizeStorageKey));
      return pageSizeOptions.includes(cachedPageSize) ? cachedPageSize : defaultPageSize;
    } catch {
      return defaultPageSize;
    }
  });

  const initial = useRef(true);
  const queued = useRef<PromiseWithResolvers<void> & { firstPage: boolean }>();
  const frame = useRef<number>();

  const getData = useMemoizedFn(
    async (
      page: number = pageNum,
      { size = pageSize, scroll = false }: { size?: number; scroll?: boolean } = {}
    ) => {
      const requested = forceFirstPage ? 1 : page;
      if (frame.current !== undefined) window.cancelAnimationFrame(frame.current);
      await run(
        async (controller) => {
          const fetchPage = async (num: number) => {
            const result = await withRequestAbortController(controller, () =>
              api(
                Object.assign({}, params, { offset: (num - 1) * size, pageSize: size }),
                controller
              )
            );
            if (!Array.isArray(result?.list))
              throw new Error(t('common:core.chat.error.data_error'));
            return result;
          };
          let num = requested;
          let result = await fetchPage(num);
          // 删除末页后最多补查一次，即使总数与空页短暂不一致也只往前翻。
          if (!controller.signal.aborted && num > 1 && !result.list.length && result.total > 0) {
            num = Math.min(Math.max(1, Math.ceil(result.total / size)), num - 1);
            result = await fetchPage(num);
          }
          return { result, num: result.total === 0 ? 1 : num };
        },
        {
          initial: initial.current,
          onSuccess: ({ result, num }) => {
            initial.current = false;
            setResponse(result);
            setData(result.list);
            setTotal(result.total);
            setPageNum(num);
            if (size !== pageSize) {
              setPageSize(size);
              if (pageSizeStorageKey) {
                try {
                  window.localStorage.setItem(pageSizeStorageKey, String(size));
                } catch {
                  /* 浏览器禁用本地存储时仍可切换每页条数。 */
                }
              }
            }
            if (storeToQuery && num !== queryPage)
              void router.replace({
                pathname: router.pathname,
                query: { ...router.query, page: num }
              });
            if (scroll || forceFirstPage) {
              frame.current = window.requestAnimationFrame(() => {
                const explicitTarget = scrollContainerRef?.current;
                scrollPaginationContentToTop({
                  target: explicitTarget ?? paginationRef.current,
                  alignToTarget: Boolean(explicitTarget)
                });
              });
            }
            onSuccess?.(result, { pageNum: num, pageSize: size });
            onChange?.(num, size);
          },
          onError: (reason) => {
            initial.current = false;
            onError?.(reason, size);
          }
        }
      );
    }
  );
  const onPageSizeChange = useMemoizedFn((size: number) => {
    if (size === pageSize || !pageSizeOptions.includes(size)) return;
    return getData(1, { size, scroll: true });
  });
  const onPageChange = useMemoizedFn((page: number) => getData(page, { scroll: true }));
  const refresh = useMemoizedFn(
    ({
      firstPage = false,
      queueIfLoading = false
    }: { firstPage?: boolean; queueIfLoading?: boolean } = {}) => {
      if (queueIfLoading && (active.current || queued.current)) {
        const pending = (queued.current ??= { ...Promise.withResolvers<void>(), firstPage });
        pending.firstPage ||= firstPage;
        return pending.promise;
      }
      return getData(firstPage ? 1 : pageNum);
    }
  );
  const poll = useMemoizedFn(async () => {
    if (!active.current && !queued.current) await getData();
  });
  const stableParams = useMemoEnhance(() => params, [params]);
  const query = useCreation(() => ({}), autoRefresh ? [stableParams, ...refreshDeps] : refreshDeps);
  const firstQuery = useRef(query);
  const reload = useMemoizedFn(() => {
    if (firstQuery.current === query) return getData();
    initial.current = true;
    setData([]);
    setResponse(undefined);
    setTotal(0);
    setPageNum(1);
    return onPageChange(1);
  });
  useIsomorphicLayoutEffect(() => {
    void reload();
    // 排队刷新只属于发起它的查询，切换身份和卸载时都要结束等待。
    return () => {
      queued.current?.resolve();
      queued.current = undefined;
      if (frame.current !== undefined) window.cancelAnimationFrame(frame.current);
    };
  }, [query, reload]);

  // 等 React 提交成功页或回退后的筛选条件，再合并执行写操作的刷新。
  useEffect(() => {
    const pending = queued.current;
    if (!pending || isLoading || active.current) return;
    // 同一次提交中的业务 effect 可能先按旧排序重查首页，等它结束再消费队列。
    queueMicrotask(() => {
      if (queued.current !== pending || active.current) return;
      queued.current = undefined;
      pending.resolve(getData(pending.firstPage ? 1 : pageNum));
    });
  }, [active, getData, isLoading, pageNum, error]);
  useEffect(() => {
    if (!pollingInterval) return;
    const timer = setInterval(() => {
      if (pollingWhenHidden || !document.hidden) void poll();
    }, pollingInterval);
    return () => clearInterval(timer);
  }, [poll, pollingInterval, pollingWhenHidden]);

  return {
    data,
    response,
    total,
    pageNum,
    pageSize,
    isLoading,
    isInitialLoading,
    error,
    getData,
    refresh,
    poll,
    setData,
    paginationProps: {
      pageNum,
      pageSize,
      total,
      pageSizeOptions,
      isLoading,
      onPageChange,
      onPageSizeChange,
      paginationRef
    }
  };
}
