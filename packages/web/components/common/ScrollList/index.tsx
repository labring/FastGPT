import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useImperativeHandle,
  type RefObject,
  type ReactNode
} from 'react';
import { Box, type BoxProps } from '@chakra-ui/react';
import { useEventListener, useMemoizedFn, useDebounceFn, useThrottleFn } from 'ahooks';
import { useTranslation } from 'next-i18next';

const ScrollContainerContext = createContext<RefObject<HTMLDivElement> | null>(null);

/** 读取外层 ScrollList 提供的滚动容器引用（仅传递 DOM ref，不包含分页状态）。 */
export const useScrollContainerRef = () => useContext(ScrollContainerContext);

type Direction = { hasMore: boolean; loading: boolean; error: Error | null; load: () => void };
export type ScrollProps = {
  disabled?: boolean;
  isInitialLoading?: boolean;
  isLoadingMore?: boolean;
  hasMore?: boolean;
  error?: Error | null;
  loadMore?: () => void;
  retry?: () => void;
  isEmpty?: boolean;
  EmptyTip?: ReactNode;
  showNoMoreTip?: boolean;
  showPaginationTip?: boolean;
  linked?: {
    prev: Direction;
    next: Direction;
    showPrevLoading: boolean;
    restoreAnchor: () => void;
    containerRef: React.MutableRefObject<HTMLDivElement | null>;
  };
};

/** 分页提示和内容共用滚动节点，虚拟窗口与表格通过 scrollContainerRef 读取同一节点。 */
export default function ScrollList({
  scrollContainerRef,
  renderError,
  disabled,
  isInitialLoading,
  isLoadingMore,
  hasMore,
  error,
  loadMore,
  retry,
  isEmpty,
  EmptyTip,
  showNoMoreTip = true,
  showPaginationTip = true,
  linked,
  children,
  ...props
}: ScrollProps &
  BoxProps & {
    scrollContainerRef?: RefObject<HTMLDivElement>;
    renderError?: (retry: () => void) => ReactNode;
  }) {
  const { t } = useTranslation();
  const inner = useRef<HTMLDivElement>(null);
  const ref = scrollContainerRef ?? inner;
  useImperativeHandle(linked?.containerRef, () => ref.current!, [ref]);
  // Context 消费者可能晚于分页 Hook 提交，等列表子节点更新后再补偿。
  useLayoutEffect(() => {
    if (linked && !linked.prev.loading) linked.restoreAnchor();
  }, [linked, children]);

  const check = useMemoizedFn(() => {
    const node = ref.current;
    if (!node || disabled || isInitialLoading || (linked && error)) return;
    const { scrollTop, scrollHeight, clientHeight } = node;
    const bottom = scrollHeight - scrollTop - clientHeight;
    if (linked) {
      const { prev, next } = linked;
      if (bottom <= 200 && next.hasMore && !next.loading && !next.error) next.load();
      if (scrollTop <= 200 && prev.hasMore && !prev.loading && !prev.error) prev.load();
    } else if (clientHeight > 0 && hasMore && !isLoadingMore && !error && bottom <= 100) {
      loadMore?.();
    }
  });
  const { run: scheduleLinked } = useDebounceFn(() => check(), { wait: 200 });
  const { run: checkScroll } = useThrottleFn(() => check(), { wait: 50 });
  useEventListener('scroll', () => (linked ? scheduleLinked() : checkScroll()), {
    target: ref,
    passive: true
  });
  const autoLoad = linked ? scheduleLinked : check;
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(autoLoad);
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [autoLoad, ref]);
  useEffect(() => {
    autoLoad();
  }, [
    autoLoad,
    disabled,
    hasMore,
    error,
    isInitialLoading,
    isLoadingMore,
    isEmpty,
    linked,
    children
  ]);
  const hint = ({ loading, error, load, hasMore }: Direction, isPrev = false) => {
    if (isPrev && !linked?.showPrevLoading && !error) return null;
    // 有前页时给加载提示留位，避免请求开始时推移正在阅读的消息。
    const placeholder = isPrev && hasMore && !loading && !error;
    if (!error && !loading && !hasMore && !showNoMoreTip) return null;
    if (linked && !error && !loading && !placeholder) return null;
    if (error && renderError) return renderError(load);
    return (
      <Box
        role={error ? 'alert' : undefined}
        visibility={placeholder ? 'hidden' : undefined}
        textAlign="center"
        flexShrink={0}
        color="blackAlpha.500"
        fontSize="xs"
        pt={2}
      >
        {loading || placeholder ? (
          t('common:is_requesting')
        ) : error || hasMore ? (
          <>
            {error && t('common:load_failed')}{' '}
            <button type="button" disabled={disabled && !linked} onClick={() => load()}>
              {error ? t('common:refresh') : t('common:request_more')}
            </button>
          </>
        ) : (
          t('common:request_end')
        )}
      </Box>
    );
  };
  const footer =
    !linked &&
    (showPaginationTip || error) &&
    !isEmpty &&
    !isInitialLoading &&
    loadMore &&
    hint({
      loading: !!isLoadingMore,
      error: error ?? null,
      hasMore: !!hasMore,
      load: error && retry ? retry : loadMore
    });
  return (
    <Box
      ref={ref}
      h="100%"
      minH={0}
      overflow="auto"
      display={linked ? undefined : 'flex'}
      flexDirection={linked ? undefined : 'column'}
      {...props}
    >
      {linked && hint(linked.prev, true)}
      {linked && error && retry && hint({ loading: false, error, load: retry, hasMore: true })}
      <ScrollContainerContext.Provider value={ref}>{children}</ScrollContainerContext.Provider>
      {linked ? hint(linked.next) : footer}
      {isEmpty && EmptyTip}
    </Box>
  );
}
