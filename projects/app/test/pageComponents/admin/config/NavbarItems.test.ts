import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavbarItemType } from '@fastgpt/global/common/system/types';

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: true })
}));
vi.mock('@fastgpt/web/components/common/MyLoading', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: React.forwardRef<HTMLSpanElement, { name: string }>(function MockIcon({ name }, ref) {
    return React.createElement('span', { ref, 'data-icon': name });
  })
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src, onClick }: { src?: string; onClick?: () => void }) =>
    React.createElement('img', { src, onClick })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/DndDrag', () => ({
  default: ({
    children
  }: {
    children: (args: {
      provided: { droppableProps: Record<string, never>; innerRef: () => void };
    }) => React.ReactNode;
  }) => children({ provided: { droppableProps: {}, innerRef: () => {} } }),
  Draggable: ({
    children
  }: {
    children: (
      provided: {
        innerRef: () => void;
        draggableProps: { style: Record<string, never> };
        dragHandleProps: Record<string, never>;
      },
      snapshot: { isDragging: boolean }
    ) => React.ReactNode;
  }) =>
    children(
      { innerRef: () => {}, draggableProps: { style: {} }, dragHandleProps: {} },
      { isDragging: false }
    )
}));
vi.mock('@/pageComponents/admin/config/components/FormLabel', () => ({
  default: ({ title }: { title: string }) => React.createElement('label', null, title)
}));
vi.mock('@/web/common/file/api', () => ({
  getUploadAvatarPresignedUrl: vi.fn()
}));
vi.mock('@fastgpt/web/common/file/hooks/useUploadAvatar', () => ({
  useUploadAvatar: () => ({
    Component: () => null,
    handleFileSelectorOpen: vi.fn()
  })
}));

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root;
let createRoot: typeof import('react-dom/client').createRoot;
let ChakraProvider: typeof import('@chakra-ui/react').ChakraProvider;
let theme: typeof import('@fastgpt/web/styles/theme').theme;
let NavbarItems: typeof import('@/pageComponents/admin/config/components/FormField/NavbarItems').default;

const setNativeInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};

/** 校验弹窗内名称与跳转链接输入框在真实 Chakra 主题和 MyModal 纵向滚动容器下的计算样式。 */
const assertModalInputLayout = (dialog: Element) => {
  const nameInput = dialog.querySelector<HTMLInputElement>('input[name="name"]');
  const urlInput = dialog.querySelector<HTMLInputElement>('input[name="url"]');
  expect(nameInput).not.toBeNull();
  expect(urlInput).not.toBeNull();

  const modalContentStyle = dom.window.getComputedStyle(dialog);
  const nameRowStyle = dom.window.getComputedStyle(nameInput!.parentElement!);
  const scrollBodyStyle = dom.window.getComputedStyle(urlInput!.parentElement!);
  const nameInputStyle = dom.window.getComputedStyle(nameInput!);
  const urlInputStyle = dom.window.getComputedStyle(urlInput!);

  // MyModal 内容壳受 maxH="80vh" 限制，正文区为纵向 Flex 滚动容器。
  expect(modalContentStyle.maxHeight).toBe('80vh');
  expect(scrollBodyStyle.display).toBe('flex');
  expect(scrollBodyStyle.flexDirection).toBe('column');
  expect(scrollBodyStyle.minHeight).toBe('0px');

  // 名称输入框位于横向 Flex 行内，保留 flex={1} 以占满头像右侧宽度，高度为默认 36px。
  expect(nameRowStyle.display).toBe('flex');
  expect(nameRowStyle.flexDirection).not.toBe('column');
  expect(nameInputStyle.flexGrow).toBe('1');
  expect(nameInputStyle.height).toBe('36px');

  // 跳转链接输入框直接位于纵向 Flex 滚动区内：
  // 1) 不设置 flex={1}（避免 flex-basis: 0% 导致常规视口下高度坍缩）；
  // 2) 显式设置 flexShrink={0}（避免横屏/低视口触及 80vh 上限时被压缩至低于 36px）；
  // 3) 高度与名称框一致保持 36px，宽度由主题保持 100%。
  expect(urlInputStyle.height).toBe('36px');
  expect(urlInputStyle.height).toBe(nameInputStyle.height);
  expect(urlInputStyle.width).toBe('100%');
  expect(['', '0']).toContain(urlInputStyle.flexGrow);
  expect(['', 'auto']).toContain(urlInputStyle.flexBasis);
  expect(urlInputStyle.flexShrink).toBe('0');

  return { nameInput: nameInput!, urlInput: urlInput! };
};

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true
  });
  for (const key of [
    'window',
    'document',
    'navigator',
    'Element',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLIFrameElement',
    'SVGElement',
    'ShadowRoot',
    'DocumentFragment',
    'FileList',
    'Blob',
    'Event',
    'FocusEvent',
    'KeyboardEvent',
    'MouseEvent',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame'
  ] as const) {
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  dom.window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));

  // 延迟加载 ReactDOM、Chakra 与主题，确保使用已初始化的 JSDOM window/document 注入 Emotion 样式与事件系统。
  ({ createRoot } = await import('react-dom/client'));
  ({ ChakraProvider } = await import('@chakra-ui/react'));
  ({ theme } = await import('@fastgpt/web/styles/theme'));
  ({ default: NavbarItems } =
    await import('@/pageComponents/admin/config/components/FormField/NavbarItems'));
});

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('NavbarItems modal layout and submission', () => {
  it('keeps redirect url input at 36px without vertical flex shrink when adding an item', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(NavbarItems, {
            value: [],
            onChange,
            title: 'Navbar',
            description: 'Custom links'
          })
        )
      );
    });

    const addButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('admin:add')
    );
    expect(addButton).toBeDefined();

    await act(async () => {
      addButton!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const { nameInput, urlInput } = assertModalInputLayout(dialog!);

    const confirmButton = Array.from(dialog!.querySelectorAll('button')).find(
      (button) => button.textContent === 'admin:ok'
    );
    expect(confirmButton).toBeDefined();

    // 空值提交触发校验高亮且不调用 onChange。
    await act(async () => {
      confirmButton!.click();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');

    // 填完名称和链接后可正常保存并关闭弹窗。
    await act(async () => {
      setNativeInputValue(nameInput, '百度');
      setNativeInputValue(urlInput, 'https://www.baidu.com');
    });
    await act(async () => {
      confirmButton!.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        name: '百度',
        url: 'https://www.baidu.com',
        isActive: true
      })
    ]);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps redirect url input at 36px without vertical flex shrink when editing an existing item', async () => {
    const onChange = vi.fn();
    const initialItems: NavbarItemType[] = [
      {
        id: 'nav-1',
        name: '文档',
        avatar: '',
        url: 'https://doc.example.com',
        isActive: true
      }
    ];

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(NavbarItems, {
            value: initialItems,
            onChange,
            title: 'Navbar',
            description: 'Custom links'
          })
        )
      );
    });

    const editIcon = container.querySelector('[data-icon="edit"]');
    expect(editIcon).not.toBeNull();

    await act(async () => {
      editIcon!.parentElement!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const { urlInput } = assertModalInputLayout(dialog!);
    expect(urlInput.value).toBe('https://doc.example.com');

    await act(async () => {
      setNativeInputValue(urlInput, 'https://docs.example.com/v2');
    });

    const confirmButton = Array.from(dialog!.querySelectorAll('button')).find(
      (button) => button.textContent === 'admin:ok'
    );
    await act(async () => {
      confirmButton!.click();
    });

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'nav-1',
        name: '文档',
        url: 'https://docs.example.com/v2',
        isActive: true
      })
    ]);
  });
});
