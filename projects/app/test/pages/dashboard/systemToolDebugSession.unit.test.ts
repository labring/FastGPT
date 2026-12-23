import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  copyData: vi.fn(),
  toast: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post,
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

vi.mock('@/web/core/plugin/toolTag/api', () => ({
  getPluginToolTags: vi.fn().mockResolvedValue([])
}));

vi.mock('next/router', () => ({
  useRouter: () => ({
    push: vi.fn(),
    query: {}
  })
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null
}));

vi.mock('@/pageComponents/dashboard/Container', () => ({
  default: ({ children }: { children: (props: { MenuIcon: JSX.Element }) => ReactNode }) =>
    React.createElement(React.Fragment, null, children({ MenuIcon: React.createElement('span') }))
}));

vi.mock('@/web/common/system/useSystemStore', () => {
  const systemState = {
    feConfigs: {
      isPlus: true,
      pluginRemoteDebug: true
    },
    initd: true,
    setShowProModal: vi.fn()
  };
  return {
    useSystemStore: Object.assign(() => systemState, {
      getState: () => systemState
    })
  };
});

vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: {
      team: {
        permission: {
          hasManagePer: true,
          isOwner: true
        }
      }
    }
  })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' }
  })
}));

vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: true })
}));

vi.mock('@fastgpt/web/hooks/useCopyData', () => ({
  useCopyData: () => ({ copyData: mocks.copyData })
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));

vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    ConfirmModal: () => null,
    openConfirm: () => () => undefined
  })
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));

vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: React.forwardRef<HTMLDivElement, { children?: ReactNode }>(function MockMyBox(
    { children },
    ref
  ) {
    return React.createElement('div', { ref }, children);
  })
}));

vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => React.createElement('div', null, 'empty')
}));

vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({ Button }: { Button?: ReactNode }) => React.createElement('div', null, Button)
}));

vi.mock('@chakra-ui/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chakra-ui/react')>()),
  ModalBody: ({ children }: { children?: ReactNode }) => React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({ isOpen, children }: { isOpen?: boolean; children?: ReactNode }) =>
    isOpen ? React.createElement('div', { 'data-testid': 'debug-modal' }, children) : null
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/ToolCard', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/TagFilterBox', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer', () => ({
  default: () => null
}));

import SystemToolPage from '@/pages/dashboard/systemTool/index';

const flushAsync = async () => {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const setupDom = () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/'
  });
  vi.stubGlobal('React', React);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLButtonElement', dom.window.HTMLButtonElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Event', dom.window.Event);
  vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  return { dom, container };
};

const findButtonByText = (container: HTMLElement, text: string): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll('button')).find((btn) => btn.textContent?.includes(text));

const findButtonByAriaLabel = (
  container: HTMLElement,
  label: string
): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll('button')).find(
    (btn) => btn.getAttribute('aria-label') === label
  );

const clickButton = async (button: HTMLButtonElement | undefined) => {
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
  });
  await flushAsync();
};

describe('dashboard systemTool debug session modal state guards', () => {
  let root: Root | null = null;
  let dom: JSDOM | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    dom?.window.close();
    dom = null;
    vi.unstubAllGlobals();
  });

  const mountAndOpenDebugModal = async (initialDebugStatus: Record<string, unknown>) => {
    mocks.get.mockImplementation(({ url }: { url: string }) => {
      if (url === '/core/plugin/team/tool/list') {
        return Promise.resolve([]);
      }
      if (url === '/plugin/debug-channel') {
        return Promise.resolve(initialDebugStatus);
      }
      return Promise.resolve([]);
    });

    const env = setupDom();
    dom = env.dom;
    root = createRoot(env.container);
    await act(async () => {
      root?.render(React.createElement(SystemToolPage));
    });
    await flushAsync();

    await clickButton(findButtonByText(env.container, 'app:toolkit_debug_local'));
    expect(env.container.querySelector('[data-testid="debug-modal"]')).not.toBeNull();
    return env.container;
  };

  it('clears session and hides link when enable POST returns unknown status (reconnecting)', async () => {
    const container = await mountAndOpenDebugModal({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'reconnecting',
      enabled: true,
      plugins: []
    });

    // 查询返回未知状态时，不展示活跃链接，只保留生成入口
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link')).toBeDefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_copy_link')).toBeUndefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link')).toBeUndefined();

    const unknownEnableUrl =
      'https://fastgpt.example.com/api/plugin/debug-channel/connection-key/exchange?connectionKey=fgdbg_reconnecting';
    mocks.post.mockResolvedValueOnce({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'reconnecting',
      enabled: true,
      keyId: 'key-1',
      connectionKey: 'fgdbg_reconnecting',
      connectionUrl: unknownEnableUrl
    });

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link'));

    expect(mocks.post).toHaveBeenCalledWith({
      url: '/plugin/debug-channel/enable',
      data: {}
    });
    expect(container.textContent).not.toContain(unknownEnableUrl);
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_copy_link')).toBeUndefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link')).toBeUndefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link')).toBeDefined();
  });

  it('clears existing active session when refresh POST returns unknown status (reconnecting)', async () => {
    const container = await mountAndOpenDebugModal({
      tmbId: 'tmb-1',
      status: 'revoked',
      enabled: false,
      plugins: []
    });

    const activeUrl =
      'https://fastgpt.example.com/api/plugin/debug-channel/connection-key/exchange?connectionKey=fgdbg_active_1';
    const reconnectingRefreshUrl =
      'https://fastgpt.example.com/api/plugin/debug-channel/connection-key/exchange?connectionKey=fgdbg_reconnecting_2';

    mocks.post
      .mockResolvedValueOnce({
        tmbId: 'tmb-1',
        source: 'debug:tmbId:tmb-1',
        status: 'connected',
        enabled: true,
        keyId: 'key-1',
        connectionKey: 'fgdbg_active_1',
        connectionUrl: activeUrl
      })
      .mockResolvedValueOnce({
        tmbId: 'tmb-1',
        source: 'debug:tmbId:tmb-1',
        status: 'reconnecting',
        enabled: true,
        keyId: 'key-2',
        connectionKey: 'fgdbg_reconnecting_2',
        connectionUrl: reconnectingRefreshUrl
      });

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link'));
    expect(container.textContent).toContain(activeUrl);
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link')).toBeDefined();

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link'));

    expect(mocks.post).toHaveBeenNthCalledWith(2, {
      url: '/plugin/debug-channel/key/refresh',
      data: {}
    });
    expect(container.textContent).not.toContain(activeUrl);
    expect(container.textContent).not.toContain(reconnectingRefreshUrl);
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_copy_link')).toBeUndefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link')).toBeUndefined();
    expect(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link')).toBeDefined();
  });

  it('saves and updates connection link when enable and refresh POSTs return connected', async () => {
    const container = await mountAndOpenDebugModal({
      tmbId: 'tmb-1',
      status: 'revoked',
      enabled: false,
      plugins: []
    });

    const firstUrl =
      'https://fastgpt.example.com/api/plugin/debug-channel/connection-key/exchange?connectionKey=fgdbg_ok_1';
    const refreshedUrl =
      'https://fastgpt.example.com/api/plugin/debug-channel/connection-key/exchange?connectionKey=fgdbg_ok_2';

    mocks.post
      .mockResolvedValueOnce({
        tmbId: 'tmb-1',
        source: 'debug:tmbId:tmb-1',
        status: 'enabled',
        enabled: true,
        keyId: 'key-1',
        connectionKey: 'fgdbg_ok_1',
        connectionUrl: firstUrl
      })
      .mockResolvedValueOnce({
        tmbId: 'tmb-1',
        source: 'debug:tmbId:tmb-1',
        status: 'connected',
        enabled: true,
        keyId: 'key-2',
        connectionKey: 'fgdbg_ok_2',
        connectionUrl: refreshedUrl
      });

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_create_link'));
    expect(container.textContent).toContain(firstUrl);

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_refresh_link'));
    expect(container.textContent).toContain(refreshedUrl);
    expect(container.textContent).not.toContain(firstUrl);

    await clickButton(findButtonByAriaLabel(container, 'app:toolkit_debug_copy_link'));
    expect(mocks.copyData).toHaveBeenCalledWith(refreshedUrl);
  });
});
