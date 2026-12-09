import { useEffect, useLayoutEffect, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const measureElementWidth = (el: HTMLElement | null): number => {
  if (!el) return 0;
  const rectWidth = el.getBoundingClientRect().width;
  return rectWidth > 0 ? Math.ceil(rectWidth) : el.offsetWidth;
};

/**
 * 计算容器宽度内可完整展示的条目数，超宽时为 `+N` 溢出徽标预留空间。
 * 全部条目可放下时返回全量；超宽时按顺序保留尽量多的完整条目，且不低于 `minVisible`。
 */
export const countVisibleOverflowItems = ({
  itemWidths,
  overflowWidth,
  containerWidth,
  gapPx = 8,
  overflowGapPx = gapPx,
  minVisible
}: {
  itemWidths: readonly number[];
  overflowWidth: number;
  containerWidth: number;
  gapPx?: number;
  overflowGapPx?: number;
  minVisible?: number;
}): number => {
  const total = itemWidths.length;
  if (total === 0) return 0;
  if (containerWidth <= 0 || itemWidths.some((width) => width <= 0)) return total;

  const totalWidth =
    itemWidths.reduce((sum, width) => sum + width, 0) + Math.max(total - 1, 0) * gapPx;
  if (totalWidth <= containerWidth) return total;

  let usedWidth = 0;
  let visibleCount = 0;
  for (let i = 0; i < total; i++) {
    const isLast = i === total - 1;
    const itemGap = i > 0 ? gapPx : 0;
    const reserved = isLast ? 0 : overflowGapPx + overflowWidth;
    if (usedWidth + itemGap + itemWidths[i] + reserved <= containerWidth) {
      usedWidth += itemGap + itemWidths[i];
      visibleCount = i + 1;
    } else {
      break;
    }
  }

  const floor = minVisible ?? (total > 1 ? 0 : 1);
  return Math.min(total, Math.max(visibleCount, floor));
};

/**
 * 通用单行列表溢出测量 Hook：通过隐藏 DOM 测量真实条目与 `+N` 徽标宽度，
 * 自动监听容器尺寸变化（或按固定 `maxWidth` 预算）返回可完整展示的条目数。
 */
export const useOverflowCount = ({
  itemKey,
  itemCount,
  gapPx = 8,
  overflowGapPx = gapPx,
  minVisible,
  maxWidth,
  itemSelector = '[data-overflow-item]',
  badgeSelector = '[data-overflow-badge]'
}: {
  itemKey: unknown;
  itemCount: number;
  gapPx?: number;
  overflowGapPx?: number;
  minVisible?: number;
  maxWidth?: number;
  itemSelector?: string;
  badgeSelector?: string;
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [visibleCount, setVisibleCount] = useState(itemCount);

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!measure || (maxWidth === undefined && !container)) {
      setVisibleCount(itemCount);
      return;
    }

    const calculate = () => {
      const itemEls = Array.from(measure.querySelectorAll<HTMLElement>(itemSelector));
      const badgeEl = measure.querySelector<HTMLElement>(badgeSelector);
      const containerWidth = maxWidth ?? container?.offsetWidth ?? 0;
      setVisibleCount(
        countVisibleOverflowItems({
          itemWidths: itemEls.map(measureElementWidth),
          overflowWidth: measureElementWidth(badgeEl),
          containerWidth,
          gapPx,
          overflowGapPx,
          minVisible
        })
      );
    };

    calculate();
    if (maxWidth !== undefined || !container || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(calculate);
    observer.observe(container);
    return () => observer.disconnect();
  }, [badgeSelector, gapPx, itemCount, itemKey, itemSelector, maxWidth, minVisible, overflowGapPx]);

  return { containerRef, measureRef, visibleCount };
};
