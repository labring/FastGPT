import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type LinkedPaginationProps } from '@fastgpt/global/openapi/api';
import { Box, type BoxProps } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useScroll, useDebounceEffect, useMemoizedFn } from 'ahooks';
import { useRequest } from './useRequest';

const threshold = 200;

type LinkedScrollResponse = {
  list: object[];
  hasMorePrev: boolean;
  hasMoreNext: boolean;
};

export type LinkedScrollPaginationLoading = {
  prev: boolean;
  next: boolean;
};

export type LinkedScrollDataProps = BoxProps & {
  children: ReactNode;
  ScrollContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
  /** 显式传递分页状态，使 memo 包裹的布局也能更新请求提示。 */
  paginationLoading?: LinkedScrollPaginationLoading;
};

/**
 * 加载以锚点为中心的关联列表，并按滚动位置补充前后数据。
 * 关闭分页时仍保留滚动容器和初始锚点请求，适用于只展示单条数据的场景。
 * 查询参数变化时立即切换数据窗口，首次加载未完成时也会重查，并丢弃旧参数的响应。
 * 实际发出初始化或完整刷新时切换窗口版本，丢弃此前的初始化与分页响应。
 * 滚动层只展示前后分页的请求文字；初始化与追加的加载状态交给外层决定显示效果。
 * 调用方可自定义业务标识，用于滚动及分页定位，默认读取 id。
 */
export function useLinkedScroll<
  TParams extends LinkedPaginationProps,
  TData extends LinkedScrollResponse
>(
  api: (data: TParams) => Promise<TData>,
  {
    pageSize = 20,
    params = {},
    currentData,
    currentId = currentData?.id,
    getItemId,
    defaultScroll = 'top',
    getScrollTarget,
    enablePagination = true,
    showPrevLoading = true,
    showErrorToast = true
  }: {
    pageSize?: number;
    params?: Record<string, any>;
    currentData?: { id: string; anchor?: any };
    /** 初始定位及滚动使用的业务标识；未传时兼容 currentData.id。 */
    currentId?: string;
    /** 列表项的业务标识，默认读取 id；聊天记录可使用 dataId。 */
    getItemId?: (item: TData['list'][number]) => string;
    defaultScroll?: 'top' | 'bottom';
    /** 列表项内部有更精确的阅读起点时，由业务返回实际需要对齐的元素。 */
    getScrollTarget?: (element: HTMLElement) => HTMLElement;
    enablePagination?: boolean;
    showPrevLoading?: boolean;
    showErrorToast?: boolean;
  }
) {
  const { t } = useTranslation();
  const [dataList, setDataList] = useState<TData['list']>([]);
  const [hasMorePrev, setHasMorePrev] = useState(true);
  const [hasMoreNext, setHasMoreNext] = useState(true);

  // 锚点，用于记录顶部和底部的数据
  const anchorRef = useRef({
    top: null as TData['list'][number] | null,
    bottom: null as TData['list'][number] | null
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLElement | null>>(new Map());
  const previousParamsRef = useRef(params);
  const paramsVersionRef = useRef(0);
  const initialRequestVersionRef = useRef(0);
  // 滚动事件和布局变化可能在请求状态完成渲染前重复触发，使用 ref 立即锁住同一方向的分页请求。
  const prevLoadingRef = useRef(false);
  const nextLoadingRef = useRef(false);

  const getId = useMemoizedFn((item: TData['list'][number]): string => {
    const value = getItemId ? getItemId(item) : Reflect.get(item, 'id');
    if (typeof value !== 'string')
      throw new Error('useLinkedScroll requires getItemId for items without an id.');
    return value;
  });

  const scrollToItem = useCallback(
    (id?: string) => {
      const defaultItem = defaultScroll === 'top' ? dataList[0] : dataList.at(-1);
      const targetId = id ?? (defaultItem ? getId(defaultItem) : undefined);

      if (!targetId) {
        return;
      }

      const itemIndex = dataList.findIndex((item) => getId(item) === targetId);
      if (itemIndex === -1) {
        return;
      }

      const tryScroll = () => {
        const element = itemRefs.current.get(targetId);
        if (!element || !containerRef.current) {
          requestAnimationFrame(tryScroll);
          return;
        }

        const elementRect = (getScrollTarget?.(element) ?? element).getBoundingClientRect();
        const containerRect = containerRef.current.getBoundingClientRect();

        const scrollTop = containerRef.current.scrollTop + elementRect.top - containerRect.top;

        containerRef.current.scrollTo({
          top: scrollTop
        });
      };

      tryScroll();
    },
    [dataList, defaultScroll, getScrollTarget, getId]
  );

  const scrollSign = useRef(false);

  /** 本地替换完整窗口时同步游标，并丢弃替换前发出的请求，避免已删除的数据被重新合并。 */
  const replaceDataList = useCallback(
    (response: Pick<TData, 'list' | 'hasMorePrev' | 'hasMoreNext'>) => {
      paramsVersionRef.current += 1;
      scrollSign.current = false;
      anchorRef.current = {
        top: response.list[0] ?? null,
        bottom: response.list.at(-1) ?? null
      };
      setHasMorePrev(response.hasMorePrev);
      setHasMoreNext(response.hasMoreNext);
      setDataList(response.list);
    },
    []
  );

  const { runAsync: loadInitData, loading: isInitialLoading } = useRequest(
    async ({ scrollWhenFinish, refresh } = { scrollWhenFinish: true, refresh: false }) => {
      // 缓存定位也会取代在途的窗口请求，前后分页继续按窗口版本校验。
      const initialRequestVersion = ++initialRequestVersionRef.current;
      // 已经被加载的数据，直接滚动到该位置
      const item = dataList.find((item) => getId(item) === currentId);
      if (item && !refresh) {
        scrollToItem(getId(item));
        return;
      }

      // 完整请求替换整个数据窗口；即使参数未变，也需让旧分页和旧刷新失效。
      const paramsVersion = ++paramsVersionRef.current;
      const response = await api({
        initialId: currentId,
        anchor: currentData?.anchor,
        pageSize,
        ...params
      } as TParams);
      if (
        initialRequestVersion !== initialRequestVersionRef.current ||
        paramsVersion !== paramsVersionRef.current
      )
        return;

      if (refresh) {
        itemRefs.current.clear();
      }

      setHasMorePrev(response.hasMorePrev);
      setHasMoreNext(response.hasMoreNext);

      scrollSign.current = scrollWhenFinish;
      setDataList(response.list);
      anchorRef.current = {
        top: response.list[0] ?? null,
        bottom: response.list.at(-1) ?? null
      };

      return response;
    },
    {
      refreshDeps: [currentData, currentId],
      manual: false,
      errorToast: showErrorToast ? undefined : ''
    }
  );
  useEffect(() => {
    // 首次请求期间也可能切换会话；只跳过挂载，不跳过尚未完成初始化时的参数变化。
    if (previousParamsRef.current === params) return;
    previousParamsRef.current = params;
    paramsVersionRef.current += 1;
    anchorRef.current = {
      top: null,
      bottom: null
    };
    itemRefs.current.clear();
    setHasMorePrev(true);
    setHasMoreNext(true);
    setDataList([]);
    loadInitData({ refresh: true, scrollWhenFinish: true });
  }, [params, loadInitData]);
  useEffect(() => {
    if (scrollSign.current) {
      scrollSign.current = false;
      scrollToItem(currentId);
    }
  }, [dataList, currentId, scrollToItem]);

  const { runAsync: loadPrevData, loading: prevLoading } = useRequest(
    async (scrollRef = containerRef) => {
      if (!anchorRef.current.top || !hasMorePrev || isInitialLoading || prevLoadingRef.current)
        return;

      prevLoadingRef.current = true;

      try {
        const paramsVersion = paramsVersionRef.current;
        const prevScrollTop = scrollRef?.current?.scrollTop || 0;
        const prevScrollHeight = scrollRef?.current?.scrollHeight || 0;

        // 前后分页可并发，各自由外层 useRequest 管理，避免共享请求实例丢弃另一方向的返回。
        const response = await api({
          prevId: getId(anchorRef.current.top),
          anchor: Reflect.get(anchorRef.current.top, 'anchor'),
          pageSize,
          ...params
        } as TParams);

        if (paramsVersion !== paramsVersionRef.current) return;
        if (!response) return;

        setHasMorePrev(response.hasMorePrev);

        if (response.list.length > 0) {
          setDataList((prev) => [...response.list, ...prev]);
          anchorRef.current.top = response.list[0];

          setTimeout(() => {
            if (scrollRef?.current) {
              const newHeight = scrollRef.current.scrollHeight;
              const heightDiff = newHeight - prevScrollHeight;
              scrollRef.current.scrollTop = prevScrollTop + heightDiff;
            }
          }, 0);
        }

        return response;
      } finally {
        prevLoadingRef.current = false;
      }
    },
    {
      refreshDeps: [hasMorePrev, isInitialLoading, params, pageSize],
      errorToast: showErrorToast ? undefined : ''
    }
  );

  const { runAsync: loadNextData, loading: nextLoading } = useRequest(
    async (scrollRef = containerRef) => {
      if (!anchorRef.current.bottom || !hasMoreNext || isInitialLoading || nextLoadingRef.current)
        return;

      nextLoadingRef.current = true;

      try {
        const paramsVersion = paramsVersionRef.current;
        const prevScrollTop = scrollRef?.current?.scrollTop || 0;

        const response = await api({
          nextId: getId(anchorRef.current.bottom),
          anchor: Reflect.get(anchorRef.current.bottom, 'anchor'),
          pageSize,
          ...params
        } as TParams);

        if (paramsVersion !== paramsVersionRef.current) return;
        if (!response) return;

        setHasMoreNext(response.hasMoreNext);

        if (response.list.length > 0) {
          setDataList((prev) => [...prev, ...response.list]);
          anchorRef.current.bottom = response.list[response.list.length - 1];

          setTimeout(() => {
            if (scrollRef?.current) {
              scrollRef.current.scrollTop = prevScrollTop;
            }
          }, 0);
        }

        return response;
      } finally {
        nextLoadingRef.current = false;
      }
    },
    {
      refreshDeps: [hasMoreNext, isInitialLoading, params, pageSize],
      errorToast: showErrorToast ? undefined : ''
    }
  );

  const isLoading = isInitialLoading || prevLoading || nextLoading;
  const paginationLoading = useMemo(
    () => ({ prev: prevLoading, next: nextLoading }),
    [prevLoading, nextLoading]
  );

  // 组件引用保持稳定；跨 memo 布局时通过 paginationLoading prop 驱动更新，避免重建滚动 DOM。
  const ScrollData = useMemoizedFn(function ScrollData({
    children,
    ScrollContainerRef,
    paginationLoading: paginationLoadingProp,
    ...props
  }: LinkedScrollDataProps) {
    const loading = paginationLoadingProp ?? paginationLoading;
    // If external ref is provided, use it; otherwise use internal ref
    const actualContainerRef = ScrollContainerRef || containerRef;
    const scroll = useScroll(actualContainerRef);

    const setRefs = useCallback(
      (el: HTMLDivElement | null) => {
        containerRef.current = el;
        if (ScrollContainerRef) {
          ScrollContainerRef.current = el;
        }
      },
      [ScrollContainerRef]
    );

    useDebounceEffect(
      () => {
        if (!enablePagination || !actualContainerRef?.current || isLoading) return;

        const { scrollTop, scrollHeight, clientHeight } = actualContainerRef.current;

        // 滚动到底部附近，加载更多下方数据
        if (
          hasMoreNext &&
          anchorRef.current.bottom &&
          scrollTop + clientHeight >= scrollHeight - threshold &&
          !nextLoadingRef.current
        ) {
          loadNextData(actualContainerRef);
        }

        // 滚动到顶部附近，加载更多上方数据
        if (
          hasMorePrev &&
          anchorRef.current.top &&
          scrollTop <= threshold &&
          !prevLoadingRef.current
        ) {
          loadPrevData(actualContainerRef);
        }
      },
      [scroll, enablePagination, isLoading, hasMorePrev, hasMoreNext],
      { wait: 200 }
    );

    return (
      <Box ref={setRefs} h={'100%'} minH={0} overflow={'auto'} {...props}>
        {showPrevLoading && hasMorePrev && loading.prev && (
          <Box mt={2} fontSize={'xs'} color={'blackAlpha.500'} textAlign={'center'}>
            {t('common:is_requesting')}
          </Box>
        )}
        {children}
        {hasMoreNext && loading.next && (
          <Box mt={2} fontSize={'xs'} color={'blackAlpha.500'} textAlign={'center'}>
            {t('common:is_requesting')}
          </Box>
        )}
      </Box>
    );
  });

  return {
    dataList,
    setDataList,
    replaceDataList,
    hasMorePrev,
    hasMoreNext,
    isLoading,
    isInitialLoading,
    isLoadingMore: prevLoading || nextLoading,
    paginationLoading,
    loadInitData,
    ScrollData,
    itemRefs,
    scrollToItem
  };
}
