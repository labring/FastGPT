const formInputSelector = 'input, textarea, select';
const contentEditableSelector = '[contenteditable]';

const isElement = (value: unknown): value is Element =>
  typeof value === 'object' &&
  value !== null &&
  'nodeType' in value &&
  value.nodeType === 1 &&
  'closest' in value &&
  typeof value.closest === 'function';

const getElementFromNode = (target?: EventTarget | Node | null): Element | null => {
  if (!target || typeof target !== 'object') return null;

  if (isElement(target)) {
    return target;
  }

  if ('parentElement' in target && isElement(target.parentElement)) {
    return target.parentElement;
  }

  return null;
};

const getClassName = (element: Element) => {
  const className = (element as { className?: unknown }).className;
  if (typeof className === 'string') return className.toLowerCase();
  if (
    className &&
    typeof className === 'object' &&
    typeof (className as { baseVal?: unknown }).baseVal === 'string'
  ) {
    return (className as { baseVal: string }).baseVal.toLowerCase();
  }

  return '';
};

const isEditableElement = (target?: EventTarget | Node | null) => {
  const element = getElementFromNode(target);
  if (!element) return false;

  if (element.closest(formInputSelector)) return true;

  const contentEditableElement = element.closest(contentEditableSelector);
  if (contentEditableElement) {
    const editableValue = contentEditableElement.getAttribute('contenteditable');
    if (editableValue !== 'false') return true;
  }

  const className = getClassName(element);
  return className.includes('prompteditor') || className.includes('contenteditable');
};

/**
 * 判断工作流画布快捷键是否应让文本编辑区优先处理。
 * ahooks 的全局 keydown 回调在 Lexical/contenteditable 选区场景下可能拿到 body 作为
 * target，因此需要同时检查事件目标、当前焦点和 Selection 锚点。
 */
export const isWorkflowShortcutInputtingTarget = (target?: EventTarget | Node | null) => {
  if (isEditableElement(target)) return true;

  if (typeof document !== 'undefined' && isEditableElement(document.activeElement)) return true;

  const selection =
    typeof window !== 'undefined' && typeof window.getSelection === 'function'
      ? window.getSelection()
      : null;
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;

  return isEditableElement(selection.anchorNode) || isEditableElement(selection.focusNode);
};

/**
 * 系统级截图快捷键可能让浏览器丢失 Meta/Ctrl 的 keyup；下一次未带修饰键的指针或键盘事件到达时，
 * 主动补齐释放事件，避免 xyflow 的按键状态粘滞。
 */
export const resetWorkflowModifierKeyPress = (
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  onReset?: () => void
) => {
  // Shift 框选依赖 xyflow 内部的 keyup 状态；补发其他修饰键的 keyup 会被误判为 Shift 释放。
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    typeof document === 'undefined'
  )
    return;

  onReset?.();

  for (const [key, code] of [
    ['Meta', 'MetaLeft'],
    ['Control', 'ControlLeft']
  ] as const) {
    document.dispatchEvent(new KeyboardEvent('keyup', { key, code, bubbles: true }));
  }
};

/** 撤销重做快捷键只需要修饰键与主键，不依赖完整 KeyboardEvent，便于单测。 */
export type WorkflowHistoryShortcutEvent = Pick<
  KeyboardEvent,
  'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'
>;

/**
 * 解析画布撤销重做快捷键：Ctrl/Cmd+Z 撤销，Ctrl/Cmd+Shift+Z 与 Ctrl+Y 重做。
 * 与旧 ahooks 组合键（ctrl.z / meta.z / ctrl.shift.z / meta.shift.z / ctrl.y / meta.y）等价，
 * 其余组合（含 Alt 组合与 Ctrl+Shift+Y）一律不接管，交回浏览器或输入控件。
 */
export const getWorkflowHistoryShortcut = (
  event: WorkflowHistoryShortcutEvent
): 'undo' | 'redo' | undefined => {
  if (event.altKey || !(event.ctrlKey || event.metaKey)) return undefined;

  const key = event.key.toLowerCase();
  if (key === 'y') return event.shiftKey ? undefined : 'redo';
  if (key !== 'z') return undefined;
  return event.shiftKey ? 'redo' : 'undo';
};

/** 多个并行节点可能同时显示下一步；一次按键只触发当前画布的一次普通单步。 */
export const getDebugStepShortcutButton = (event: KeyboardEvent, canvas: HTMLElement | null) => {
  if (
    event.key !== 'F10' ||
    !canvas ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    isWorkflowShortcutInputtingTarget(event.target)
  )
    return null;

  const target = getElementFromNode(event.target);
  if (target && target !== canvas.ownerDocument.body && !canvas.contains(target)) return null;
  if (canvas.querySelector('[data-debug-awaiting-input]')) return null;
  return canvas.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="F10"]:enabled');
};

/** 缩放和演示模式只在画布内接管按键，输入、按钮和浏览器保留自己的行为。 */
export const getWorkflowCanvasShortcut = ({
  event,
  mouseInCanvas
}: {
  event: KeyboardEvent;
  mouseInCanvas: boolean;
}): 'zoomIn' | 'zoomOut' | 'present' | undefined => {
  if (!mouseInCanvas || event.defaultPrevented || event.isComposing || event.altKey) return;
  const hasCtrlOrMeta = event.ctrlKey || event.metaKey;
  if (!hasCtrlOrMeta && !(event.shiftKey && event.code === 'Space')) return;
  if (isWorkflowShortcutInputtingTarget(event.target)) return;
  if (getElementFromNode(event.target)?.closest('button, a[href], [role="button"]')) return;

  if (!hasCtrlOrMeta) return 'present';
  if (event.code === 'NumpadAdd' || event.code === 'Equal') return 'zoomIn';
  if (event.code === 'NumpadSubtract' || event.code === 'Minus') return 'zoomOut';
};

/**
 * 由 Runtime 托管撤销的字段标记：这些字段不维护自己的撤销栈（Lexical 本地历史按秒合并输入，
 * 会与逐条记录的 Runtime 历史打架），撤销重做快捷键必须交给画布统一处理。
 */
export const EXTERNAL_HISTORY_SELECTOR = '[data-workflow-history="external"]';

/**
 * 判断快捷键目标是否落在 Runtime 托管字段内。
 * 与 isWorkflowShortcutInputtingTarget 一样兜底 activeElement：Lexical 选区场景下，
 * 全局 keydown 回调可能拿到 body 作为 target。
 */
export const isExternalHistoryTarget = (target?: EventTarget | Node | null) => {
  if (getElementFromNode(target)?.closest(EXTERNAL_HISTORY_SELECTOR)) return true;
  if (typeof document === 'undefined') return false;
  return !!getElementFromNode(document.activeElement)?.closest(EXTERNAL_HISTORY_SELECTOR);
};
