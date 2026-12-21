import React, {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type RefObject
} from 'react';
import { MenuList, type MenuListProps, type MenuProps, useMenuContext } from '@chakra-ui/react';
import { useMemoizedFn } from 'ahooks';

const DEFAULT_MENU_MAX_WIDTH = 'calc(100vw - 24px)';
const VIEWPORT_HORIZONTAL_MARGIN = 24;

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

/** 计算菜单最大宽度：普通场景使用视口 CSS 宽度，画布内按 viewport 缩放比例换算到局部坐标。 */
const resolveCanvasMenuMaxWidth = (trigger: HTMLElement | null): string => {
  const viewport = getCanvasViewport(trigger);
  if (!viewport) return DEFAULT_MENU_MAX_WIDTH;

  const doc = viewport.ownerDocument;
  const viewportWidth = doc.documentElement.clientWidth || doc.defaultView?.innerWidth || 0;
  if (viewportWidth <= 0) return DEFAULT_MENU_MAX_WIDTH;

  const scale = getCanvasViewportScale(viewport);
  return `${Math.max(0, viewportWidth - VIEWPORT_HORIZONTAL_MARGIN) / scale}px`;
};

/** 菜单上下都放不下时，仍用 Popper 将它限制在视口内。 */
export const useCanvasMenuModifiers = ({
  isOpen,
  triggerRef,
  modifiers
}: {
  isOpen: boolean;
  triggerRef: RefObject<HTMLElement>;
  modifiers?: MenuProps['modifiers'];
}): MenuProps['modifiers'] => {
  const [isInCanvas, setIsInCanvas] = useState(false);
  useEffect(() => {
    if (isOpen) {
      setIsInCanvas(Boolean(getCanvasViewport(triggerRef.current)));
    }
  }, [isOpen, triggerRef]);

  return useMemo(
    () =>
      isOpen && isInCanvas
        ? [
            ...(modifiers ?? []),
            { name: 'preventOverflow', options: { altAxis: true, tether: false, padding: 8 } }
          ]
        : modifiers,
    [isOpen, isInCanvas, modifiers]
  );
};

/** 追踪画布缩放与窗口尺寸变化，返回换算到菜单局部坐标系的视口最大宽度。 */
export const useCanvasMenuMaxWidth = ({
  isOpen,
  triggerRef
}: {
  isOpen: boolean;
  triggerRef: RefObject<HTMLElement>;
}): string => {
  const [maxWidth, setMaxWidth] = useState(DEFAULT_MENU_MAX_WIDTH);
  const syncMaxWidth = useCallback(() => {
    const next = resolveCanvasMenuMaxWidth(triggerRef.current);
    setMaxWidth((prev) => (prev === next ? prev : next));
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    syncMaxWidth();

    const viewport = getCanvasViewport(triggerRef.current);
    if (!viewport) return;

    const view = viewport.ownerDocument.defaultView;
    const observer = new MutationObserver(syncMaxWidth);
    observer.observe(viewport, { attributes: true, attributeFilter: ['style'] });
    view?.addEventListener('resize', syncMaxWidth);
    return () => {
      observer.disconnect();
      view?.removeEventListener('resize', syncMaxWidth);
    };
  }, [isOpen, syncMaxWidth, triggerRef]);

  return maxWidth;
};

/** 菜单随画布缩放，视口移动或宽度约束更新后重新计算定位。 */
export const CanvasMenuList = forwardRef<HTMLDivElement, MenuListProps>(
  function CanvasMenuList(props, ref) {
    const { buttonRef, forceUpdate, isOpen } = useMenuContext();
    const updatePosition = useMemoizedFn(forceUpdate);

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

      // React Flow 平移和缩放只更新 transform，Popper 的 scroll/resize 监听不会触发。
      const observer = new MutationObserver(updatePosition);
      observer.observe(viewport, { attributes: true, attributeFilter: ['style'] });
      return () => observer.disconnect();
    }, [buttonRef, isOpen, updatePosition]);

    return <MenuList {...props} ref={ref} />;
  }
);
