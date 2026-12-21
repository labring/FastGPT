import { JSDOM } from 'jsdom';
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ContentTypes } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemReadType } from '@fastgpt/global/core/workflow/type/node';

const mocks = vi.hoisted(() => ({
  putUpdateHttpTool: vi.fn(),
  reloadApp: vi.fn(),
  toast: vi.fn(),
  nodes: [] as StoreNodeItemReadType[],
  chatTestProps: undefined as
    | {
        currentTool?: { name: string; method: string; path: string };
        isUnsupportedTool?: boolean;
      }
    | undefined
}));

vi.mock('@chakra-ui/react', async (importOriginal) => {
  const original = await importOriginal<typeof import('@chakra-ui/react')>();
  const react = await import('react');
  const wrapper = ({ children, role }: { children?: ReactNode; role?: string }) =>
    react.createElement('div', { role }, children);
  const input = react.forwardRef<HTMLInputElement, Record<string, unknown>>((props, ref) =>
    react.createElement('input', {
      name: typeof props.name === 'string' ? props.name : undefined,
      placeholder: typeof props.placeholder === 'string' ? props.placeholder : undefined,
      value: typeof props.value === 'string' ? props.value : undefined,
      onChange: typeof props.onChange === 'function' ? props.onChange : undefined,
      onBlur: typeof props.onBlur === 'function' ? props.onBlur : undefined,
      ref
    })
  );
  const textarea = react.forwardRef<HTMLTextAreaElement, Record<string, unknown>>((props, ref) =>
    react.createElement('textarea', {
      name: typeof props.name === 'string' ? props.name : undefined,
      placeholder: typeof props.placeholder === 'string' ? props.placeholder : undefined,
      value: typeof props.value === 'string' ? props.value : undefined,
      onChange: typeof props.onChange === 'function' ? props.onChange : undefined,
      onBlur: typeof props.onBlur === 'function' ? props.onBlur : undefined,
      ref
    })
  );
  return {
    ...original,
    Box: wrapper,
    Flex: wrapper,
    Center: wrapper,
    ModalBody: wrapper,
    ModalFooter: wrapper,
    Accordion: wrapper,
    AccordionItem: wrapper,
    AccordionButton: wrapper,
    AccordionPanel: wrapper,
    AccordionIcon: () => null,
    Table: wrapper,
    Thead: wrapper,
    Tbody: wrapper,
    Tr: wrapper,
    Th: wrapper,
    Td: wrapper,
    Switch: () => null,
    Input: input,
    Textarea: textarea,
    Button: ({
      children,
      onClick,
      isDisabled
    }: {
      children?: ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
    }) => react.createElement('button', { type: 'button', onClick, disabled: isDisabled }, children)
  };
});

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.total !== undefined ? `${key}:${String(params.total)}` : key
  })
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (
    service: (...args: unknown[]) => unknown,
    options: Record<string, unknown> = {}
  ) => ({
    loading: false,
    runAsync: async (...args: unknown[]) => {
      const result = await service(...args);
      if (typeof options.onSuccess === 'function') {
        options.onSuccess(result, args);
      }
      return result;
    }
  })
}));
vi.mock('use-context-selector', () => ({
  useContextSelector: (_context: unknown, selector: (value: unknown) => unknown) =>
    selector({
      appDetail: { _id: '68ad85a7463006c963799a12', name: 'HTTP App', nodes: mocks.nodes },
      reloadApp: mocks.reloadApp
    })
}));
vi.mock('@/pageComponents/app/detail/context', () => ({ AppContext: {} }));
vi.mock('@/web/core/app/api/httpTools', () => ({
  putUpdateHttpTool: mocks.putUpdateHttpTool
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ tip, onClick }: { tip?: string; onClick?: (e: React.MouseEvent) => void }) =>
    React.createElement('button', { type: 'button', 'aria-label': tip, onClick }, tip)
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({
    children,
    role,
    onClick
  }: {
    children?: ReactNode;
    role?: string;
    onClick?: () => void;
  }) => React.createElement('div', { role, onClick }, children)
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: { children?: ReactNode }) => React.createElement('span', null, children)
}));
vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({ children }: { children?: ReactNode }) => React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: ({ children }: { children?: ReactNode }) =>
    React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/Input/HttpInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/PromptEditor', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@/components/common/secret/HeaderAuthForm', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Edit/HTTPTools/AppCard', () => ({ default: () => null }));
vi.mock('@/pageComponents/app/detail/Edit/HTTPTools/ChatTest', () => ({
  default: (props: {
    currentTool?: { name: string; method: string; path: string };
    isUnsupportedTool?: boolean;
  }) => {
    mocks.chatTestProps = props;
    return null;
  }
}));
vi.mock('@/pageComponents/app/detail/Edit/HTTPTools/SchemaConfigModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/app/detail/Edit/HTTPTools/CurlImportModal', () => ({
  default: () => null
}));

const { default: Edit } = await import('@/pageComponents/app/detail/Edit/HTTPTools/Edit');
const { default: ManualToolModal } =
  await import('@/pageComponents/app/detail/Edit/HTTPTools/ManualToolModal');

describe('HTTPTools editor mixed-config guard', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.putUpdateHttpTool.mockReset().mockResolvedValue(undefined);
    mocks.reloadApp.mockReset();
    mocks.toast.mockReset();
    mocks.nodes = [];
    mocks.chatTestProps = undefined;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('shows real tools, displays unsupported notice, disables Add, and blocks overwrite on mixed toolset', async () => {
    mocks.nodes = [
      {
        nodeId: 'http-toolset-root',
        name: 'Mixed HTTP Tools',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            toolList: [
              {
                name: 'validJson',
                description: 'Valid JSON tool',
                path: '/valid',
                method: 'POST',
                staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
              },
              {
                name: 'futureGraphql',
                description: 'Future GraphQL tool',
                path: '/graphql',
                method: 'POST',
                staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
              }
            ]
          }
        }
      }
    ];

    await act(async () => {
      root.render(React.createElement(Edit));
    });

    expect(container.textContent).toContain('app:HTTP_tools_list_with_number:2');
    expect(container.textContent).toContain('validJson');
    expect(container.textContent).toContain('futureGraphql');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'app:http_toolset_unsupported_edit_tips'
    );

    const addButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common:Add'
    );
    expect(addButton?.disabled).toBe(true);
    expect(container.querySelector('[aria-label="common:Edit"]')).toBeNull();
    expect(container.querySelector('[aria-label="common:Delete"]')).toBeNull();

    // 即使直接挂载 ManualToolModal 并尝试提交，也绝不能向服务端发送整份覆盖更新请求
    await act(async () => {
      root.render(
        React.createElement(ManualToolModal, {
          onClose: vi.fn(),
          editingTool: {
            name: '',
            description: 'New tool',
            path: '/new',
            method: 'POST',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        })
      );
    });
    const confirmButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common:Confirm'
    );
    expect(confirmButton?.disabled).toBe(true);
    await act(async () => {
      confirmButton?.click();
      await Promise.resolve();
    });
    expect(mocks.putUpdateHttpTool).not.toHaveBeenCalled();
  });

  it('allows adding a manual tool when the HTTP toolset is legally empty', async () => {
    mocks.nodes = [
      {
        nodeId: 'http-toolset-empty',
        name: 'Empty HTTP Tools',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            toolList: []
          }
        }
      }
    ];

    await act(async () => {
      root.render(React.createElement(Edit));
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    const addButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common:Add'
    );
    expect(addButton?.disabled).toBe(false);

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(ManualToolModal, {
          onClose,
          editingTool: {
            name: '',
            description: '',
            path: '',
            method: 'GET',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' }
          }
        })
      );
    });

    const nameInput = container.querySelector<HTMLInputElement>('input[name="name"]');
    const descInput = container.querySelector<HTMLTextAreaElement>('textarea[name="description"]');
    const pathInput = container.querySelector<HTMLInputElement>('input[name="path"]');
    if (!nameInput || !descInput || !pathInput) {
      throw new Error('Missing manual tool form inputs');
    }
    await act(async () => {
      nameInput.value = 'createdTool';
      Simulate.change(nameInput);
      descInput.value = 'Created tool';
      Simulate.change(descInput);
      pathInput.value = '/created';
      Simulate.change(pathInput);
    });

    const confirmButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common:Confirm'
    );
    expect(confirmButton?.disabled).toBe(false);
    await act(async () => {
      confirmButton?.click();
      await Promise.resolve();
    });

    expect(mocks.putUpdateHttpTool).toHaveBeenCalledTimes(1);
    expect(mocks.putUpdateHttpTool).toHaveBeenCalledWith({
      appId: '68ad85a7463006c963799a12',
      toolList: [
        expect.objectContaining({
          name: 'createdTool',
          description: 'Created tool',
          path: '/created',
          method: 'get'
        })
      ]
    });
  });

  it('tracks duplicate-named HTTP tools by row index for debug, edit, save, and delete', async () => {
    mocks.nodes = [
      {
        nodeId: 'http-toolset-dup',
        name: 'Duplicate HTTP Tools',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            toolList: [
              {
                name: 'demo',
                description: 'First demo tool',
                path: '/first',
                method: 'post',
                inputSchema: { type: 'object', properties: {}, required: [] },
                outputSchema: { type: 'object', properties: {}, required: [] }
              },
              {
                name: 'demo',
                description: 'Second demo tool',
                path: '/second',
                method: 'get',
                inputSchema: { type: 'object', properties: {}, required: [] },
                outputSchema: { type: 'object', properties: {}, required: [] }
              }
            ]
          }
        }
      }
    ];

    await act(async () => {
      root.render(React.createElement(Edit));
    });

    expect(mocks.chatTestProps?.currentTool).toMatchObject({
      name: 'demo',
      method: 'post',
      path: '/first'
    });
    expect(mocks.chatTestProps?.isUnsupportedTool).toBe(false);

    const rows = Array.from(container.querySelectorAll<HTMLDivElement>('[role="group"]'));
    expect(rows).toHaveLength(2);

    // 点击第二行同名工具：调试区必须收到第二行 GET /second，而不是第一行 POST /first
    await act(async () => {
      rows[1]?.click();
    });
    expect(mocks.chatTestProps?.currentTool).toMatchObject({
      name: 'demo',
      method: 'get',
      path: '/second'
    });
    expect(mocks.chatTestProps?.isUnsupportedTool).toBe(false);

    // 点击第二行编辑按钮：弹窗必须回填第二行 GET /second，且保存只替换第二行
    const secondEditButton = rows[1]?.querySelector<HTMLButtonElement>(
      '[aria-label="common:Edit"]'
    );
    expect(secondEditButton).not.toBeNull();
    await act(async () => {
      secondEditButton?.click();
    });

    const pathInput = container.querySelector<HTMLInputElement>('input[name="path"]');
    const descInput = container.querySelector<HTMLTextAreaElement>('textarea[name="description"]');
    expect(pathInput?.value).toBe('/second');
    expect(descInput?.value).toBe('Second demo tool');

    if (!pathInput || !descInput) {
      throw new Error('Missing manual tool edit form inputs');
    }
    await act(async () => {
      pathInput.value = '/second-updated';
      Simulate.change(pathInput);
      descInput.value = 'Updated second tool';
      Simulate.change(descInput);
    });

    const confirmButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'common:Confirm'
    );
    await act(async () => {
      confirmButton?.click();
      await Promise.resolve();
    });

    expect(mocks.putUpdateHttpTool).toHaveBeenCalledTimes(1);
    expect(mocks.putUpdateHttpTool).toHaveBeenLastCalledWith({
      appId: '68ad85a7463006c963799a12',
      toolList: [
        expect.objectContaining({
          name: 'demo',
          method: 'post',
          path: '/first',
          description: 'First demo tool'
        }),
        expect.objectContaining({
          name: 'demo',
          method: 'get',
          path: '/second-updated',
          description: 'Updated second tool'
        })
      ]
    });

    // 点击第二行删除按钮：仅删除第二行，保留第一行同名工具
    const secondDeleteButton = rows[1]?.querySelector<HTMLButtonElement>(
      '[aria-label="common:Delete"]'
    );
    expect(secondDeleteButton).not.toBeNull();
    await act(async () => {
      secondDeleteButton?.click();
      await Promise.resolve();
    });

    expect(mocks.putUpdateHttpTool).toHaveBeenCalledTimes(2);
    expect(mocks.putUpdateHttpTool).toHaveBeenLastCalledWith({
      appId: '68ad85a7463006c963799a12',
      toolList: [
        expect.objectContaining({
          name: 'demo',
          method: 'post',
          path: '/first'
        })
      ]
    });
  });

  it('does not leak runnable first row to ChatTest when selecting a duplicate-named unsupported second row', async () => {
    mocks.nodes = [
      {
        nodeId: 'http-toolset-dup-mixed',
        name: 'Duplicate Mixed HTTP Tools',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            toolList: [
              {
                name: 'demo',
                description: 'Valid JSON demo',
                path: '/first',
                method: 'post',
                staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
              },
              {
                name: 'demo',
                description: 'Future GraphQL demo',
                path: '/second',
                method: 'post',
                staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
              }
            ]
          }
        }
      }
    ];

    await act(async () => {
      root.render(React.createElement(Edit));
    });

    // 默认选中第一行合法工具时可调试
    expect(mocks.chatTestProps?.currentTool).toMatchObject({
      name: 'demo',
      method: 'post',
      path: '/first'
    });
    expect(mocks.chatTestProps?.isUnsupportedTool).toBe(false);

    // 点击第二行未知类型工具时，严禁把同名第一行传给调试区，且标记为不支持
    const rows = Array.from(container.querySelectorAll<HTMLDivElement>('[role="group"]'));
    expect(rows).toHaveLength(2);
    await act(async () => {
      rows[1]?.click();
    });
    expect(mocks.chatTestProps?.currentTool).toBeUndefined();
    expect(mocks.chatTestProps?.isUnsupportedTool).toBe(true);
  });
});
