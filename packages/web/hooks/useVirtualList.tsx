import React, {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { Box } from '@chakra-ui/react';
import { useEventListener, useMemoizedFn, useSize } from 'ahooks';

type VirtualListItem<T> = {
  index: number;
  data: T;
};

const defaultOverscan = 5;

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

const useVirtualWindow = <T,>({
  data,
  containerRef,
  itemHeight,
  overscan
}: {
  data: T[];
  containerRef: RefObject<HTMLDivElement>;
  itemHeight: number;
  overscan: number;
}) => {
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

  const list = useMemo<VirtualListItem<T>[]>(
    () =>
      data.slice(range.start, range.end).map((item, index) => ({
        data: item,
        index: range.start + index
      })),
    [data, range.end, range.start]
  );

  return {
    list,
    topPlaceholderHeight: getVirtualPlaceholderHeight({
      itemCount: range.start,
      itemHeight: rowHeight
    }),
    bottomPlaceholderHeight: getVirtualPlaceholderHeight({
      itemCount: data.length - range.end,
      itemHeight: rowHeight
    })
  };
};

export const useStaticVirtualList = <T,>({
  data,
  itemHeight,
  overscan = defaultOverscan,
  containerRef: externalContainerRef
}: {
  data: T[];
  itemHeight: number;
  overscan?: number;
  containerRef?: RefObject<HTMLDivElement>;
}) => {
  const internalContainerRef = useRef<HTMLDivElement>(null);
  const containerRef = externalContainerRef ?? internalContainerRef;
  const { list, topPlaceholderHeight, bottomPlaceholderHeight } = useVirtualWindow({
    data,
    containerRef,
    itemHeight,
    overscan
  });

  const scrollToTop = useMemoizedFn(() => {
    if (containerRef.current) containerRef.current.scrollTop = 0;
  });

  return {
    containerRef,
    virtualDataList: list,
    topPlaceholderHeight,
    bottomPlaceholderHeight,
    scrollToTop
  };
};

/** 沿用单列窗口的占位高度，滚动与分页统一交给外层 ScrollList。 */
export function VirtualListContent({
  topPlaceholderHeight,
  bottomPlaceholderHeight,
  children
}: {
  topPlaceholderHeight: number;
  bottomPlaceholderHeight: number;
  children: ReactNode;
}) {
  return (
    <Box flexShrink={0} display="flex" flexDirection="column">
      {topPlaceholderHeight > 0 && (
        <Box flexShrink={0} h={topPlaceholderHeight + 'px'} pointerEvents="none" />
      )}
      {children}
      {bottomPlaceholderHeight > 0 && (
        <Box flexShrink={0} h={bottomPlaceholderHeight + 'px'} pointerEvents="none" />
      )}
    </Box>
  );
}
