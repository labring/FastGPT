import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavbarItemType } from '@fastgpt/global/common/system/types';
import NavbarItems from '@/pageComponents/admin/config/components/FormField/NavbarItems';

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
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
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
vi.mock('@chakra-ui/react', () => {
  type ContainerProps = React.PropsWithChildren<{
    display?: string;
    flexDirection?: string;
    flex?: string | number;
    onClick?: React.MouseEventHandler<HTMLDivElement>;
  }>;

  const Box = React.forwardRef<HTMLDivElement, ContainerProps>(function MockBox(
    { children, display, flexDirection, flex, onClick },
    ref
  ) {
    return React.createElement(
      'div',
      {
        ref,
        'data-display': display,
        'data-flex-direction': flexDirection,
        'data-flex': flex !== undefined ? String(flex) : undefined,
        onClick
      },
      children
    );
  });

  const Flex = React.forwardRef<HTMLDivElement, ContainerProps>(function MockFlex(
    { children, display = 'flex', flexDirection = 'row', flex, onClick },
    ref
  ) {
    return React.createElement(
      'div',
      {
        ref,
        'data-display': display,
        'data-flex-direction': flexDirection,
        'data-flex': flex !== undefined ? String(flex) : undefined,
        onClick
      },
      children
    );
  });

  type InputProps = React.InputHTMLAttributes<HTMLInputElement> & {
    flex?: string | number;
    isInvalid?: boolean;
  };

  const Input = React.forwardRef<HTMLInputElement, InputProps>(function MockInput(
    { flex, isInvalid, name, placeholder, onChange, onBlur, defaultValue, value },
    ref
  ) {
    return React.createElement('input', {
      ref,
      name,
      placeholder,
      defaultValue,
      value,
      onChange,
      onBlur,
      'data-flex': flex !== undefined ? String(flex) : undefined,
      'data-invalid': isInvalid ? 'true' : 'false'
    });
  });

  return {
    Box,
    Flex,
    Input,
    Button: ({
      children,
      onClick
    }: React.PropsWithChildren<{ onClick?: React.MouseEventHandler<HTMLButtonElement> }>) =>
      React.createElement('button', { type: 'button', onClick }, children),
    Switch: ({
      isChecked,
      onChange
    }: {
      isChecked?: boolean;
      onChange?: React.ChangeEventHandler<HTMLInputElement>;
    }) => React.createElement('input', { type: 'checkbox', checked: isChecked, onChange }),
    Modal: ({ children, isOpen }: React.PropsWithChildren<{ isOpen?: boolean }>) =>
      isOpen ? React.createElement('div', { role: 'dialog' }, children) : null,
    ModalOverlay: () => null,
    ModalContent: Box,
    ModalCloseButton: () => React.createElement('button', { type: 'button' }, 'close')
  };
});

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root;

const setNativeInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};

beforeEach(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('Event', dom.window.Event);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // 延迟加载 react-dom/client，确保 React 在已有 JSDOM window/document 后初始化事件系统。
  const { createRoot } = await import('react-dom/client');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('NavbarItems modal layout and submission', () => {
  it('omits flex={1} on redirect url input inside MyModal vertical flex body when adding an item', async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(NavbarItems, {
          value: [],
          onChange,
          title: 'Navbar',
          description: 'Custom links'
        })
      );
    });

    const addButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('admin:add')
    );
    expect(addButton).toBeDefined();

    await act(async () => {
      addButton!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const nameInput = dialog!.querySelector<HTMLInputElement>('input[name="name"]');
    const urlInput = dialog!.querySelector<HTMLInputElement>('input[name="url"]');
    expect(nameInput).not.toBeNull();
    expect(urlInput).not.toBeNull();

    // 名称输入框位于横向 Flex 行内，保留 flex={1} 以占满头像右侧宽度。
    expect(nameInput!.parentElement?.getAttribute('data-display')).toBe('flex');
    expect(nameInput!.parentElement?.getAttribute('data-flex-direction')).toBe('row');
    expect(nameInput!.getAttribute('data-flex')).toBe('1');

    // 跳转链接输入框直接处于 MyModal 的纵向 Flex 内容容器中，不能设置 flex={1}（否则 flex-basis: 0% 会压扁高度）。
    expect(urlInput!.parentElement?.getAttribute('data-display')).toBe('flex');
    expect(urlInput!.parentElement?.getAttribute('data-flex-direction')).toBe('column');
    expect(urlInput!.getAttribute('data-flex')).toBeNull();

    const confirmButton = Array.from(dialog!.querySelectorAll('button')).find(
      (button) => button.textContent === 'admin:ok'
    );
    expect(confirmButton).toBeDefined();

    // 空值提交触发校验高亮且不调用 onChange。
    await act(async () => {
      confirmButton!.click();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(nameInput!.getAttribute('data-invalid')).toBe('true');
    expect(urlInput!.getAttribute('data-invalid')).toBe('true');

    // 填完名称和链接后可正常保存并关闭弹窗。
    await act(async () => {
      setNativeInputValue(nameInput!, '百度');
      setNativeInputValue(urlInput!, 'https://www.baidu.com');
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
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps redirect url input free of flex={1} and preserves edits when editing an existing item', async () => {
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
        React.createElement(NavbarItems, {
          value: initialItems,
          onChange,
          title: 'Navbar',
          description: 'Custom links'
        })
      );
    });

    const editIcon = container.querySelector('[data-icon="edit"]');
    expect(editIcon).not.toBeNull();

    await act(async () => {
      editIcon!.parentElement!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const urlInput = dialog!.querySelector<HTMLInputElement>('input[name="url"]');
    expect(urlInput).not.toBeNull();
    expect(urlInput!.value).toBe('https://doc.example.com');
    expect(urlInput!.parentElement?.getAttribute('data-flex-direction')).toBe('column');
    expect(urlInput!.getAttribute('data-flex')).toBeNull();

    await act(async () => {
      setNativeInputValue(urlInput!, 'https://docs.example.com/v2');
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
