import { Box } from '@chakra-ui/react';
import React, {
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { useEventListener, useMemoizedFn, useSize } from 'ahooks';
import { useScrollContainerRef } from '../components/common/ScrollList';

export type VirtualListItem<T> = {
  index: number;
  data: T;
};

const defaultOverscan = 5;
const defaultBatchRows = 15;
const defaultGridColumnCount = 1;
const defaultEstimatedRowHeight = 160;
const defaultEstimatedRowGap = 20;
const defaultPreloadRootMargin = '0px 0px 800px 0px';
const defaultOverscanRows = 6;
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type VirtualScrollWindowOptions = {
  containerRef: RefObject<HTMLElement | null>;
  syncWindow: (options?: { usePreload?: boolean }) => void;
  listenToWindow?: boolean;
};

/**
 * 统一虚拟列表的滚动调度。
 * 滚动和 resize 事件只安排一个 animation frame，避免高频事件重复计算窗口；
 * usePreload 由网格的底部观察器使用，用于在进入预加载区域时提前刷新窗口。
 */
export const useVirtualScrollWindow = ({
  containerRef,
  syncWindow,
  listenToWindow = false
}: VirtualScrollWindowOptions) => {
  const animationFrameRef = useRef<number>();
  const shouldUsePreloadRef = useRef(false);
  const syncWindowRef = useMemoizedFn(syncWindow);

  const flushSyncWindow = useMemoizedFn(() => {
    animationFrameRef.current = undefined;

    const shouldUsePreload = shouldUsePreloadRef.current;
    shouldUsePreloadRef.current = false;
    syncWindowRef({ usePreload: shouldUsePreload });
  });

  const scheduleSyncWindow = useMemoizedFn(
    ({ usePreload = false }: { usePreload?: boolean } = {}) => {
      shouldUsePreloadRef.current = shouldUsePreloadRef.current || usePreload;

      if (animationFrameRef.current !== undefined || typeof window === 'undefined') return;

      animationFrameRef.current = window.requestAnimationFrame(flushSyncWindow);
    }
  );

  const schedulePreloadSyncWindow = useMemoizedFn(() => {
    scheduleSyncWindow({ usePreload: true });
  });

  const scheduleNormalSyncWindow = useMemoizedFn(() => {
    scheduleSyncWindow();
  });

  useEventListener('scroll', scheduleNormalSyncWindow, {
    target: listenToWindow ? undefined : containerRef,
    capture: listenToWindow,
    passive: true
  });
  useEventListener('resize', scheduleNormalSyncWindow, {
    passive: true
  });

  useEffect(() => {
    return () => {
      if (animationFrameRef.current !== undefined && typeof window !== 'undefined') {
        window.cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, []);

  return {
    scheduleNormalSyncWindow,
    schedulePreloadSyncWindow
  };
};

/** 计算虚拟列表上下占位高度，支持带固定间距的网格行和无间距的普通列表。 */
export const getVirtualPlaceholderHeight = ({
  itemCount,
  itemHeight,
  itemGap = 0
}: {
  itemCount: number;
  itemHeight: number;
  itemGap?: number;
}) => (itemCount > 0 ? itemCount * itemHeight + (itemCount - 1) * itemGap : 0);

const getRootMarginBottom = (rootMargin: string) => {
  const parts = rootMargin.trim().split(/\s+/);
  const bottom = parts.length === 3 || parts.length === 4 ? parts[2] : parts[0];
  const value = Number.parseFloat(bottom);

  return Number.isNaN(value) ? 0 : value;
};

export type UseVirtualListViewParams<T> = {
  layout?: 'list';
  data: T[];
  itemHeight: number;
  overscan?: number;
  containerRef?: RefObject<HTMLDivElement>;
};

export type UseVirtualListViewReturn<T> = {
  containerRef: RefObject<HTMLDivElement>;
  virtualDataList: VirtualListItem<T>[];
  topPlaceholderHeight: number;
  bottomPlaceholderHeight: number;
  scrollToTop: () => void;
};

/** 单列定高虚拟窗口；未显式传 containerRef 时自动消费外层 ScrollList 的容器引用。 */
export function useVirtualListView<T>({
  data,
  itemHeight,
  overscan = defaultOverscan,
  containerRef: externalContainerRef
}: Omit<UseVirtualListViewParams<T>, 'layout'>): UseVirtualListViewReturn<T> {
  const contextContainerRef = useScrollContainerRef();
  const internalContainerRef = useRef<HTMLDivElement>(null);
  const containerRef = externalContainerRef ?? contextContainerRef ?? internalContainerRef;

  const size = useSize(containerRef);
  const previousContainerRef = useRef<HTMLDivElement | null>(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const rowHeight = Math.max(itemHeight, 1);

  const syncWindow = useMemoizedFn(() => {
    const container = containerRef.current;
    if (!container || data.length === 0) {
      setRange((state) => (state.start === 0 && state.end === 0 ? state : { start: 0, end: 0 }));
      return;
    }

    const visibleStart = Math.min(
      Math.floor(Math.max(container.scrollTop, 0) / rowHeight),
      data.length - 1
    );
    const visibleCount = Math.max(Math.ceil(container.clientHeight / rowHeight), 1);
    const start = Math.max(visibleStart - overscan, 0);
    const end = Math.min(data.length, visibleStart + visibleCount + overscan);

    setRange((state) => (state.start === start && state.end === end ? state : { start, end }));
  });

  useVirtualScrollWindow({
    containerRef,
    syncWindow
  });

  useBrowserLayoutEffect(() => {
    syncWindow();
  }, [data.length, itemHeight, overscan, size?.height, size?.width, syncWindow]);

  useBrowserLayoutEffect(() => {
    if (previousContainerRef.current !== containerRef.current) {
      previousContainerRef.current = containerRef.current;
      syncWindow();
    }
  });

  const virtualDataList = useMemo<VirtualListItem<T>[]>(
    () =>
      data.slice(range.start, range.end).map((item, index) => ({
        data: item,
        index: range.start + index
      })),
    [data, range.end, range.start]
  );

  const scrollToTop = useMemoizedFn(() => {
    if (containerRef.current) containerRef.current.scrollTop = 0;
  });

  return {
    containerRef,
    virtualDataList,
    topPlaceholderHeight: getVirtualPlaceholderHeight({
      itemCount: range.start,
      itemHeight: rowHeight
    }),
    bottomPlaceholderHeight: getVirtualPlaceholderHeight({
      itemCount: data.length - range.end,
      itemHeight: rowHeight
    }),
    scrollToTop
  };
}

export type UseVirtualGridViewParams<T> = {
  layout: 'grid';
  list: T[];
  /** 列表上下文变化时用于重置虚拟窗口，例如目录、搜索词或 tab 变化。 */
  listKey: string;
  /** 实际承载列表滚动的容器；位于 ScrollList 内部时可省略，自动从 Context 读取。 */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** Grid 中不属于 list 的固定卡片数量，例如“新建”入口。 */
  reservedSlotCount?: number;
  batchRows?: number;
  defaultColumnCount?: number;
  estimatedRowHeight?: number;
  estimatedRowGap?: number;
  preloadRootMargin?: string;
  overscanRows?: number;
  maxRenderRows?: number;
  loadingItemCount?: number;
  renderLoadingItem?: (index: number) => ReactNode;
};

type VirtualGridItemRenderer<T> = (item: T) => ReactNode;

type VirtualGridItemsState<T> = {
  leadingList: T[];
  visibleList: T[];
  hasMore: boolean;
  topPlaceholderHeight: number;
  bottomPlaceholderHeight: number;
  loadMoreRef: RefObject<HTMLDivElement>;
  loadingStartIndex: number;
  loadingEndIndex: number;
  renderLoadingItem?: (index: number) => ReactNode;
};

export type UseVirtualGridViewReturn<T> = {
  gridRef: RefObject<HTMLDivElement>;
  renderVirtualGridItems: (renderItem: VirtualGridItemRenderer<T>) => ReactNode;
};

const VirtualGridItems = <T,>({
  leadingList,
  visibleList,
  renderItem,
  hasMore,
  topPlaceholderHeight,
  bottomPlaceholderHeight,
  loadMoreRef,
  loadingStartIndex,
  loadingEndIndex,
  renderLoadingItem
}: VirtualGridItemsState<T> & { renderItem: VirtualGridItemRenderer<T> }) => (
  <>
    {leadingList.map(renderItem)}
    {topPlaceholderHeight > 0 && (
      <Box gridColumn={'1 / -1'} h={`${topPlaceholderHeight}px`} pointerEvents={'none'} />
    )}
    {visibleList.map(renderItem)}
    {renderLoadingItem &&
      Array.from({ length: Math.max(loadingEndIndex - loadingStartIndex, 0) }).map((_, index) => (
        <Fragment key={`loading-${loadingStartIndex + index}`}>
          {renderLoadingItem(loadingStartIndex + index)}
        </Fragment>
      ))}
    {hasMore && (
      <Box
        gridColumn={'1 / -1'}
        h={`${Math.max(bottomPlaceholderHeight, 1)}px`}
        position={'relative'}
      >
        <Box ref={loadMoreRef} position={'absolute'} top={0} left={0} right={0} h={'1px'} />
      </Box>
    )}
  </>
);

/** 响应式 Grid 虚拟窗口；未显式传 scrollContainerRef 时自动消费外层 ScrollList 的容器引用。 */
export function useVirtualGridView<T>({
  list,
  listKey,
  scrollContainerRef: externalScrollContainerRef,
  reservedSlotCount = 0,
  batchRows = defaultBatchRows,
  defaultColumnCount = defaultGridColumnCount,
  estimatedRowHeight = defaultEstimatedRowHeight,
  estimatedRowGap = defaultEstimatedRowGap,
  preloadRootMargin = defaultPreloadRootMargin,
  overscanRows = defaultOverscanRows,
  maxRenderRows,
  loadingItemCount = 0,
  renderLoadingItem
}: Omit<UseVirtualGridViewParams<T>, 'layout'>): UseVirtualGridViewReturn<T> {
  const contextScrollContainerRef = useScrollContainerRef();
  const fallbackScrollContainerRef = useRef<HTMLElement | null>(null);
  const scrollContainerRef =
    externalScrollContainerRef ?? contextScrollContainerRef ?? fallbackScrollContainerRef;

  const gridRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const [gridColumnCount, setGridColumnCount] = useState(defaultColumnCount);
  const [rowHeight, setRowHeight] = useState(estimatedRowHeight);
  const [rowGap, setRowGap] = useState(estimatedRowGap);
  const [windowRowsState, setWindowRowsState] = useState({
    key: listKey,
    startRow: 0,
    endRow: batchRows
  });
  const windowRowsStateRef = useRef(windowRowsState);
  const rowHeightRef = useRef(estimatedRowHeight);
  const rowGapRef = useRef(estimatedRowGap);
  const pendingScrollAnchorRef = useRef<{
    scrollTop: number;
    topPlaceholderHeight: number;
  }>();
  const overflowAnchorStateRef = useRef<{
    element: HTMLElement;
    value: string;
  }>();

  const resolvedMaxRenderRows = Math.max(maxRenderRows ?? Math.max(batchRows * 2, 30), batchRows);
  const resolvedLoadingItemCount = Math.max(loadingItemCount, 0);
  const totalSlotCount = list.length + resolvedLoadingItemCount + reservedSlotCount;
  const totalRows = Math.ceil(totalSlotCount / gridColumnCount);

  const updateGridMetrics = useMemoizedFn(() => {
    const grid = gridRef.current;
    if (!grid) return;

    const scrollContainer = scrollContainerRef.current;
    const gridStyle = getComputedStyle(grid);
    const gridTemplateColumns = gridStyle.gridTemplateColumns;
    const columnCount =
      gridTemplateColumns && gridTemplateColumns !== 'none'
        ? gridTemplateColumns.split(' ').filter(Boolean).length
        : defaultColumnCount;

    setGridColumnCount((prev) => (prev === columnCount ? prev : columnCount));

    const nextRowGap = Number.parseFloat(gridStyle.rowGap);
    if (!Number.isNaN(nextRowGap)) {
      setRowGap((prev) => {
        if (prev === nextRowGap) return prev;
        if (scrollContainer) {
          pendingScrollAnchorRef.current = {
            scrollTop: scrollContainer.scrollTop,
            topPlaceholderHeight: getVirtualPlaceholderHeight({
              itemCount: windowRowsStateRef.current.startRow,
              itemHeight: rowHeightRef.current,
              itemGap: rowGapRef.current
            })
          };
        }
        return nextRowGap;
      });
    }

    const measuredNode = grid.querySelector('[data-virtual-item]');
    if (measuredNode instanceof HTMLElement) {
      const nextRowHeight = measuredNode.getBoundingClientRect().height;
      if (nextRowHeight > 0) {
        setRowHeight((prev) => {
          if (prev === nextRowHeight) return prev;
          if (scrollContainer) {
            pendingScrollAnchorRef.current = {
              scrollTop: scrollContainer.scrollTop,
              topPlaceholderHeight: getVirtualPlaceholderHeight({
                itemCount: windowRowsStateRef.current.startRow,
                itemHeight: rowHeightRef.current,
                itemGap: rowGapRef.current
              })
            };
          }
          return nextRowHeight;
        });
      }
    }
  });

  useLayoutEffect(() => {
    windowRowsStateRef.current = windowRowsState;
    rowHeightRef.current = rowHeight;
    rowGapRef.current = rowGap;
  }, [rowGap, rowHeight, windowRowsState]);

  useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current;
    const scrollContainer = scrollContainerRef.current;
    if (!anchor || !scrollContainer) return;

    const nextTopPlaceholderHeight = getVirtualPlaceholderHeight({
      itemCount: windowRowsStateRef.current.startRow,
      itemHeight: rowHeightRef.current,
      itemGap: rowGapRef.current
    });
    const scrollDelta = nextTopPlaceholderHeight - anchor.topPlaceholderHeight;

    if (scrollDelta !== 0) {
      scrollContainer.scrollTop = Math.max(anchor.scrollTop + scrollDelta, 0);
    }
    pendingScrollAnchorRef.current = undefined;
  }, [rowGap, rowHeight, scrollContainerRef]);

  useEffect(() => {
    updateGridMetrics();

    const grid = gridRef.current;
    if (!grid) return;

    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            updateGridMetrics();
          });

    resizeObserver?.observe(grid);
    window.addEventListener('resize', updateGridMetrics);

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', updateGridMetrics);
    };
  }, [list.length, updateGridMetrics]);

  const leadingItemCount = useMemo(() => {
    const remainingSlotCount = reservedSlotCount % gridColumnCount;
    if (remainingSlotCount === 0) return 0;
    return Math.min(list.length, gridColumnCount - remainingSlotCount);
  }, [gridColumnCount, list.length, reservedSlotCount]);

  const fixedRowCount = Math.ceil((reservedSlotCount + leadingItemCount) / gridColumnCount);
  const totalVirtualRows = Math.max(totalRows - fixedRowCount, 0);
  const rowFullHeight = Math.max(rowHeight + rowGap, 1);
  const fixedSectionOffset = fixedRowCount * rowFullHeight;
  const preloadBottomMargin = getRootMarginBottom(preloadRootMargin);

  const syncWindowRows = useMemoizedFn(({ usePreload = false }: { usePreload?: boolean } = {}) => {
    const grid = gridRef.current;
    if (!grid) return;

    if (totalVirtualRows === 0) {
      setWindowRowsState((state) =>
        state.key === listKey && state.startRow === 0 && state.endRow === 0
          ? state
          : { key: listKey, startRow: 0, endRow: 0 }
      );
      return;
    }

    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const gridRect = grid.getBoundingClientRect();
    const scrollContainerRect = scrollContainer.getBoundingClientRect();
    const gridContentTop = gridRect.top - scrollContainerRect.top + scrollContainer.scrollTop;

    const virtualViewportTop = Math.max(
      scrollContainer.scrollTop - gridContentTop - fixedSectionOffset,
      0
    );
    const virtualViewportBottom = Math.max(
      scrollContainer.scrollTop +
        scrollContainer.clientHeight -
        gridContentTop -
        fixedSectionOffset +
        (usePreload ? preloadBottomMargin : 0),
      0
    );

    const visibleStartRow = Math.min(
      Math.floor(virtualViewportTop / rowFullHeight),
      totalVirtualRows
    );
    const visibleEndRow = Math.min(
      Math.ceil(virtualViewportBottom / rowFullHeight),
      totalVirtualRows
    );

    const viewportRowCount = Math.max(visibleEndRow - visibleStartRow, 1);
    const targetRenderRows = Math.min(
      totalVirtualRows,
      Math.max(batchRows, viewportRowCount + overscanRows * 2)
    );

    let nextStartRow = Math.max(visibleStartRow - overscanRows, 0);
    let nextEndRow = Math.min(
      Math.max(visibleEndRow + overscanRows, nextStartRow + batchRows),
      totalVirtualRows
    );

    const missingRows = targetRenderRows - (nextEndRow - nextStartRow);
    if (missingRows > 0) {
      const appendRows = Math.min(missingRows, totalVirtualRows - nextEndRow);
      nextEndRow += appendRows;
      nextStartRow = Math.max(nextStartRow - (missingRows - appendRows), 0);
    }

    if (nextEndRow - nextStartRow > resolvedMaxRenderRows) {
      const centeredStartRow = Math.max(
        Math.min(
          visibleStartRow - Math.floor((resolvedMaxRenderRows - viewportRowCount) / 2),
          totalVirtualRows - resolvedMaxRenderRows
        ),
        0
      );
      nextStartRow = centeredStartRow;
      nextEndRow = Math.min(centeredStartRow + resolvedMaxRenderRows, totalVirtualRows);
    }

    const currentWindowRows = windowRowsStateRef.current;
    const willUpdateWindow =
      currentWindowRows.key !== listKey ||
      currentWindowRows.startRow !== nextStartRow ||
      currentWindowRows.endRow !== nextEndRow;

    if (willUpdateWindow) {
      const activeElement = document.activeElement;
      if (activeElement instanceof HTMLElement && grid.contains(activeElement)) {
        activeElement.blur();
      }
    }

    setWindowRowsState((state) =>
      state.key === listKey && state.startRow === nextStartRow && state.endRow === nextEndRow
        ? state
        : { key: listKey, startRow: nextStartRow, endRow: nextEndRow }
    );
  });

  const { schedulePreloadSyncWindow: schedulePreloadSyncWindowRows } = useVirtualScrollWindow({
    containerRef: scrollContainerRef,
    syncWindow: syncWindowRows,
    listenToWindow: false
  });

  useEffect(() => {
    updateGridMetrics();
    schedulePreloadSyncWindowRows();
  }, [
    leadingItemCount,
    list.length,
    listKey,
    resolvedLoadingItemCount,
    schedulePreloadSyncWindowRows,
    updateGridMetrics
  ]);

  useLayoutEffect(() => {
    const nextScrollContainer = scrollContainerRef.current;
    const currentState = overflowAnchorStateRef.current;

    if (currentState?.element === nextScrollContainer) return;

    if (currentState) {
      currentState.element.style.overflowAnchor = currentState.value;
    }

    if (!nextScrollContainer) {
      overflowAnchorStateRef.current = undefined;
      return;
    }

    overflowAnchorStateRef.current = {
      element: nextScrollContainer,
      value: nextScrollContainer.style.overflowAnchor
    };
    nextScrollContainer.style.overflowAnchor = 'none';
  });

  useLayoutEffect(() => {
    return () => {
      const currentState = overflowAnchorStateRef.current;
      if (!currentState) return;
      currentState.element.style.overflowAnchor = currentState.value;
      overflowAnchorStateRef.current = undefined;
    };
  }, [scrollContainerRef]);

  const activeWindowRows =
    windowRowsState.key === listKey
      ? windowRowsState
      : { key: listKey, startRow: 0, endRow: batchRows };

  const startRow = Math.min(activeWindowRows.startRow, totalVirtualRows);
  const endRow = Math.min(Math.max(activeWindowRows.endRow, startRow), totalVirtualRows);

  const virtualStartIndex = startRow * gridColumnCount;
  const virtualEndIndex = endRow * gridColumnCount;
  const visibleStartIndex = leadingItemCount + virtualStartIndex;
  const visibleEndIndex = Math.min(leadingItemCount + virtualEndIndex, list.length);
  const virtualListLength = Math.max(list.length - leadingItemCount, 0);
  const loadingStartIndex = Math.max(virtualStartIndex - virtualListLength, 0);
  const loadingEndIndex = Math.min(virtualEndIndex - virtualListLength, resolvedLoadingItemCount);

  const leadingList = useMemo(() => list.slice(0, leadingItemCount), [leadingItemCount, list]);
  const visibleList = useMemo(
    () => list.slice(visibleStartIndex, visibleEndIndex),
    [list, visibleEndIndex, visibleStartIndex]
  );

  const hasMore = endRow < totalVirtualRows;
  const topPlaceholderHeight = getVirtualPlaceholderHeight({
    itemCount: startRow,
    itemHeight: rowHeight,
    itemGap: rowGap
  });
  const bottomPlaceholderHeight = getVirtualPlaceholderHeight({
    itemCount: Math.max(totalVirtualRows - endRow, 0),
    itemHeight: rowHeight,
    itemGap: rowGap
  });

  const virtualGridItemsState = useMemo<VirtualGridItemsState<T>>(
    () => ({
      leadingList,
      visibleList,
      hasMore,
      topPlaceholderHeight,
      bottomPlaceholderHeight,
      loadMoreRef,
      loadingStartIndex,
      loadingEndIndex,
      renderLoadingItem
    }),
    [
      bottomPlaceholderHeight,
      hasMore,
      leadingList,
      loadingEndIndex,
      loadingStartIndex,
      renderLoadingItem,
      topPlaceholderHeight,
      visibleList
    ]
  );

  const renderVirtualGridItems = useCallback(
    (renderItem: VirtualGridItemRenderer<T>) => (
      <VirtualGridItems {...virtualGridItemsState} renderItem={renderItem} />
    ),
    [virtualGridItemsState]
  );

  useEffect(() => {
    if (!hasMore) return;

    const target = loadMoreRef.current;
    const scrollContainer = scrollContainerRef.current;
    if (!target || !scrollContainer || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          schedulePreloadSyncWindowRows();
        }
      },
      {
        root: scrollContainer,
        rootMargin: preloadRootMargin,
        threshold: 0.1
      }
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, [
    hasMore,
    preloadRootMargin,
    schedulePreloadSyncWindowRows,
    scrollContainerRef,
    visibleList.length
  ]);

  return {
    gridRef,
    renderVirtualGridItems
  };
}
