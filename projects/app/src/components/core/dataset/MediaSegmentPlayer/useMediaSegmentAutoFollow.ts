import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';

/**
 * 音视频分块列表的播放跟随与选中滚顶控制：
 * - 播放时默认跟随当前分块平滑滚至列表顶部，保证完整可视；
 * - 用户在列表内手动滚动（滚轮、触控滑动、拖拽滚动条或键盘翻页）时立即打断跟随；
 * - 点击播放器播放按钮或分段条后自动重新激活跟随并平滑滚顶；
 * - 用户直接在列表内点击某分块时保持原位不动，不强行顶到顶部，后续播放跨分块时再继续跟随。
 */
export const useMediaSegmentAutoFollow = ({
  scrollContainerRef,
  getItemElement,
  enabled,
  isPlaying,
  activeSegmentId,
  resetKey,
  ensureSegmentLoaded,
  loadedItemCount
}: {
  scrollContainerRef: React.RefObject<
    | (EventTarget &
        Pick<
          HTMLElement,
          | 'scrollTop'
          | 'clientWidth'
          | 'clientHeight'
          | 'scrollTo'
          | 'addEventListener'
          | 'removeEventListener'
        > & {
          getBoundingClientRect: () => { top: number };
        })
    | null
  >;
  getItemElement: (
    segmentId: string
  ) => { getBoundingClientRect: () => { top: number } } | null | undefined;
  enabled: boolean;
  isPlaying: boolean;
  activeSegmentId?: string;
  resetKey?: string;
  /** 目标分块尚未分页加载渲染时触发，由上层按需加载后续页后再完成滚动定位。 */
  ensureSegmentLoaded?: (segmentId: string) => void | Promise<void>;
  /** 已渲染分块数量；变化后重新尝试解析等待中的跨页定位目标。 */
  loadedItemCount?: number;
}) => {
  const isFollowingRef = useRef(true);
  const wasPlayingRef = useRef(false);
  const lastScrolledKeyRef = useRef('');
  const skipNextPlayScrollKeyRef = useRef('');
  const pendingScrollSegmentIdRef = useRef('');

  const scrollSegmentToTop = useCallback(
    (segmentId?: string) => {
      if (!segmentId) return false;
      const container = scrollContainerRef.current;
      if (!container) return false;
      const itemEl = getItemElement(segmentId);
      if (!itemEl) {
        pendingScrollSegmentIdRef.current = segmentId;
        void ensureSegmentLoaded?.(segmentId);
        return false;
      }
      pendingScrollSegmentIdRef.current = '';
      const targetTop = Math.max(
        0,
        itemEl.getBoundingClientRect().top -
          container.getBoundingClientRect().top +
          container.scrollTop
      );
      container.scrollTo({ top: targetTop, behavior: 'smooth' });
      lastScrolledKeyRef.current = `${resetKey ?? ''}:${segmentId}`;
      return true;
    },
    [ensureSegmentLoaded, getItemElement, resetKey, scrollContainerRef]
  );

  // 切换集合或来源文件时重置默认跟随态。
  useEffect(() => {
    isFollowingRef.current = true;
    wasPlayingRef.current = false;
    lastScrolledKeyRef.current = '';
    skipNextPlayScrollKeyRef.current = '';
    pendingScrollSegmentIdRef.current = '';
  }, [resetKey]);

  // 仅监听用户主动滚动意图，避免平滑自动滚动产生的 scroll 事件误打断跟随态。
  useEffect(() => {
    if (!enabled) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const interruptFollow = () => {
      isFollowingRef.current = false;
      pendingScrollSegmentIdRef.current = '';
    };
    const handlePointerDown = (e: PointerEvent) => {
      if (
        e.target === container &&
        (e.offsetX >= container.clientWidth || e.offsetY >= container.clientHeight)
      ) {
        interruptFollow();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        interruptFollow();
      }
    };

    container.addEventListener('wheel', interruptFollow, { passive: true });
    container.addEventListener('touchmove', interruptFollow, { passive: true });
    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('keydown', handleKeyDown);

    return () => {
      container.removeEventListener('wheel', interruptFollow);
      container.removeEventListener('touchmove', interruptFollow);
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [enabled, resetKey, scrollContainerRef]);

  // 暂停→播放时（点击播放按钮）自动重新激活跟随；播放期间处于跟随态且分块切换时自动滚顶。
  useEffect(() => {
    if (!enabled) {
      wasPlayingRef.current = isPlaying;
      return;
    }

    const justStartedPlaying = isPlaying && !wasPlayingRef.current;
    wasPlayingRef.current = isPlaying;

    if (justStartedPlaying) {
      isFollowingRef.current = true;
      if (activeSegmentId) {
        const nextKey = `${resetKey ?? ''}:${activeSegmentId}`;
        if (skipNextPlayScrollKeyRef.current === nextKey) {
          skipNextPlayScrollKeyRef.current = '';
          lastScrolledKeyRef.current = nextKey;
        } else {
          scrollSegmentToTop(activeSegmentId);
        }
      }
      return;
    }

    if (isPlaying && isFollowingRef.current && activeSegmentId) {
      const nextKey = `${resetKey ?? ''}:${activeSegmentId}`;
      if (lastScrolledKeyRef.current !== nextKey) {
        scrollSegmentToTop(activeSegmentId);
      }
    }
  }, [activeSegmentId, enabled, isPlaying, resetKey, scrollSegmentToTop]);

  // 新分页数据渲染到 DOM 后，继续完成尚未命中的跨页分块定位（用户手动滚动打断后不再接管）。
  useEffect(() => {
    if (!enabled || !isFollowingRef.current) return;
    const pendingId = pendingScrollSegmentIdRef.current;
    if (!pendingId) return;
    scrollSegmentToTop(pendingId);
  }, [enabled, loadedItemCount, scrollSegmentToTop]);

  const resumeFollowAndScrollToTop = useCallback(
    (segmentId?: string) => {
      isFollowingRef.current = true;
      skipNextPlayScrollKeyRef.current = '';
      scrollSegmentToTop(segmentId);
    },
    [scrollSegmentToTop]
  );

  const resumeFollowWithoutScroll = useCallback(
    (segmentId?: string) => {
      isFollowingRef.current = true;
      pendingScrollSegmentIdRef.current = '';
      if (segmentId) {
        const key = `${resetKey ?? ''}:${segmentId}`;
        lastScrolledKeyRef.current = key;
        skipNextPlayScrollKeyRef.current = key;
      }
    },
    [resetKey]
  );

  return {
    scrollSegmentToTop,
    resumeFollowAndScrollToTop,
    resumeFollowWithoutScroll
  };
};
