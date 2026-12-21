import React, {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type RefObject
} from 'react';
import { MenuList, type MenuListProps, type MenuProps, useMenuContext } from '@chakra-ui/react';
import { useMemoizedFn } from 'ahooks';

const VIEWPORT_SIDE_MARGIN = 12;
const DEFAULT_MENU_MAX_WIDTH = `calc(100vw - ${VIEWPORT_SIDE_MARGIN * 2}px)`;

const getCanvasViewport = (element: HTMLElement | null) =>
  element?.closest<HTMLElement>('.react-flow__viewport') ?? null;

/** 从 React Flow viewport 的 transform 提取缩放比例，避免放大时视口宽度上限被一并放大。 */
const getCanvasViewportScale = (viewport: HTMLElement | null): number => {
  if (!viewport) return 1;
  const view = viewport.ownerDocument.defaultView;
  const computedTransform = view?.getComputedStyle(viewport).transform ?? '';
  const transform =
    computedTransform && computedTransform !== 'none'
      ? computedTransform
      : viewport.style.transform;
  if (!transform || transform === 'none') return 1;

  const matrixMatch = transform.match(/matrix\(([^)]+)\)/);
  if (matrixMatch) {
    const [a, b] = matrixMatch[1].split(',').map((part) => Number.parseFloat(part.trim()));
    const scale = Math.hypot(a, b);
    if (Number.isFinite(scale) && scale > 0) return scale;
  }

  const scaleMatch = transform.match(/scale\(([^,)]+)/);
  if (scaleMatch) {
    const scale = Number.parseFloat(scaleMatch[1].trim());
    if (Number.isFinite(scale) && scale > 0) return scale;
  }

  return 1;
};

/** 统一读取画布缩放比例与当前可视宽度，供最大宽度换算和横向定位约束共用。 */
const getCanvasViewportMetrics = (viewport: HTMLElement) => {
  const doc = viewport.ownerDocument;
  const docWidth = doc.documentElement.clientWidth || doc.defaultView?.innerWidth || 0;
  const scale = getCanvasViewportScale(viewport);
  return { scale, docWidth };
};

/** 计算菜单最大宽度：普通场景使用视口 CSS 宽度，画布内按 viewport 缩放比例换算到局部坐标。 */
export const resolveCanvasMenuMaxWidth = (trigger: HTMLElement | null): string => {
  const viewport = getCanvasViewport(trigger);
  if (!viewport) return DEFAULT_MENU_MAX_WIDTH;

  const { scale, docWidth } = getCanvasViewportMetrics(viewport);
  if (docWidth <= 0) return DEFAULT_MENU_MAX_WIDTH;

  return `${Math.max(0, docWidth - VIEWPORT_SIDE_MARGIN * 2) / scale}px`;
};

/** 菜单上下都放不下时，仍用 Popper 将它限制在视口内；开启横向画布约束时在统一视觉坐标中夹紧水平位置。 */
export const useCanvasMenuModifiers = ({
  isOpen,
  triggerRef,
  modifiers,
  placement,
  clampHorizontalInCanvas = false
}: {
  isOpen: boolean;
  triggerRef: RefObject<HTMLElement>;
  modifiers?: MenuProps['modifiers'];
  placement?: MenuProps['placement'];
  clampHorizontalInCanvas?: boolean;
}): MenuProps['modifiers'] => {
  const [isInCanvas, setIsInCanvas] = useState(false);
  useEffect(() => {
    if (isOpen) {
      setIsInCanvas(Boolean(getCanvasViewport(triggerRef.current)));
    }
  }, [isOpen, triggerRef]);

  return useMemo(() => {
    if (!isOpen || !isInCanvas) return modifiers;
    if (!clampHorizontalInCanvas) {
      return [
        ...(modifiers ?? []),
        { name: 'preventOverflow', options: { altAxis: true, tether: false, padding: 8 } }
      ];
    }

    const isSidePlacement = Boolean(
      placement && (placement.startsWith('left') || placement.startsWith('right'))
    );

    return [
      ...(modifiers ?? []),
      // Popper 中 top/bottom 的 mainAxis 是水平方向、altAxis 是垂直方向；水平约束统一由下方视觉坐标换算接管，仅保留垂直防溢出。
      {
        name: 'preventOverflow',
        options: {
          mainAxis: isSidePlacement,
          altAxis: !isSidePlacement,
          tether: false,
          padding: 8
        }
      },
      {
        name: 'clampCanvasMenuHorizontal',
        enabled: true,
        phase: 'main',
        requires: ['popperOffsets'],
        requiresIfExists: ['offset', 'preventOverflow'],
        fn: ({ state }) => {
          const reference = state.elements.reference;
          const viewport = getCanvasViewport(reference instanceof HTMLElement ? reference : null);
          const popperOffsets = state.modifiersData.popperOffsets;
          if (!viewport || !popperOffsets) return;

          const { scale, docWidth } = getCanvasViewportMetrics(viewport);
          if (docWidth <= 0) return;

          // 节点的独立 transform 会成为 Popper 的定位父容器；用按钮屏幕坐标加局部偏移，兼容任意层级 transform。
          const visualLeft =
            reference.getBoundingClientRect().left +
            (popperOffsets.x - state.rects.reference.x) * scale;
          const visualWidth = state.rects.popper.width * scale;
          const minVisualLeft = VIEWPORT_SIDE_MARGIN;
          const maxVisualRight = docWidth - VIEWPORT_SIDE_MARGIN;
          const maxVisualLeft = Math.max(minVisualLeft, maxVisualRight - visualWidth);
          const clampedVisualLeft = Math.min(Math.max(visualLeft, minVisualLeft), maxVisualLeft);

          popperOffsets.x += (clampedVisualLeft - visualLeft) / scale;
        }
      }
    ];
  }, [clampHorizontalInCanvas, isOpen, isInCanvas, modifiers, placement]);
};

export type CanvasMenuListProps = MenuListProps & {
  onCanvasViewportChange?: (maxWidth: string) => void;
};

/** 菜单随画布缩放，统一监听 viewport 与窗口尺寸变化，刷新最大宽度和 Popper 定位。 */
export const CanvasMenuList = forwardRef<HTMLDivElement, CanvasMenuListProps>(
  function CanvasMenuList({ onCanvasViewportChange, ...props }, ref) {
    const { buttonRef, forceUpdate, isOpen } = useMenuContext();
    const updatePosition = useMemoizedFn(forceUpdate);
    const notifyViewportChange = useMemoizedFn((maxWidth: string) => {
      onCanvasViewportChange?.(maxWidth);
    });

    useLayoutEffect(() => {
      if (!isOpen) return;
      if (!getCanvasViewport(buttonRef.current)) return;
      // 缩放换算出的宽高约束提交到 DOM 后重算 Popper，避免沿用旧宽度定位。
      updatePosition();
    }, [buttonRef, isOpen, props.maxW, props.minW, updatePosition]);

    useEffect(() => {
      if (!isOpen) return;
      const viewport = getCanvasViewport(buttonRef.current);
      if (!viewport) return;

      const handleViewportChange = () => {
        if (onCanvasViewportChange) {
          notifyViewportChange(resolveCanvasMenuMaxWidth(buttonRef.current));
        }
        updatePosition();
      };

      const view = viewport.ownerDocument.defaultView;
      // React Flow 平移和缩放只更新 transform，Popper 的 scroll/resize 监听不会触发。
      const observer = new MutationObserver(handleViewportChange);
      observer.observe(viewport, { attributes: true, attributeFilter: ['style'] });
      view?.addEventListener('resize', handleViewportChange);
      return () => {
        observer.disconnect();
        view?.removeEventListener('resize', handleViewportChange);
      };
    }, [buttonRef, isOpen, notifyViewportChange, onCanvasViewportChange, updatePosition]);

    return <MenuList {...props} ref={ref} />;
  }
);
