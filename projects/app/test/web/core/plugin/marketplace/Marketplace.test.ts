// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '@fastgpt/web/styles/theme';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const mocks = vi.hoisted(() => ({
  router: {
    pathname: '/config/tool/marketplace',
    query: {} as Record<string, string>,
    replace: vi.fn(),
    back: vi.fn()
  },
  toast: vi.fn(),
  getMarketplaceTools: vi.fn(),
  getMarketPlaceToolTags: vi.fn(),
  getMarketplaceToolVersions: vi.fn(),
  getMarketplaceDownloadURL: vi.fn(),
  getMarketplaceToolDetail: vi.fn(),
  getAdminSystemTools: vi.fn(),
  putAdminUpdateSystemTool: vi.fn(),
  getAdminModerationPluginList: vi.fn(),
  postAdminDeleteModerationPlugin: vi.fn(),
  postAdminRestoreModerationPlugin: vi.fn(),
  getAdminExternalDatasetPluginList: vi.fn(),
  postAdminDisableExternalDatasetPlugin: vi.fn(),
  postAdminRestoreExternalDatasetPlugin: vi.fn(),
  intallPluginWithUrl: vi.fn(),
  getTeamSystemPluginList: vi.fn(),
  installTeamPluginWithUrl: vi.fn(),
  deleteTeamPlugin: vi.fn()
}));

vi.mock('next/router', () => ({ useRouter: () => mocks.router }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' }
  }),
  Trans: ({ i18nKey, values }: { i18nKey?: string; values?: Record<string, unknown> }) =>
    React.createElement('span', null, `${i18nKey ?? ''}:${JSON.stringify(values ?? {})}`)
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' }
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({ useCopyData: () => ({ copyData: vi.fn() }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { marketplaceUrl: 'https://mp.example.com' } })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => React.createElement('span', { 'data-testid': 'icon' })
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: () => React.createElement('span', { 'data-testid': 'avatar' })
}));
vi.mock('@fastgpt/web/components/core/plugin/tool/ToolDetail', () => ({
  drawerScrollbarStyles: {},
  useToolDetail: ({ toolId }: { toolId?: string }) => ({
    parentTool: { name: toolId || '', icon: '', version: '2.0.0' },
    isToolSet: false,
    subTools: [],
    readmeContent: '',
    loadingDetail: false,
    loadingReadme: false,
    detailReady: true,
    detailError: undefined,
    refreshDetail: vi.fn()
  }),
  ToolDetailBody: ({ actions }: { actions?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'tool-detail-body' }, actions)
}));
vi.mock('@/web/core/plugin/marketplace/api', () => ({
  getMarketplaceTools: mocks.getMarketplaceTools,
  getMarketPlaceToolTags: mocks.getMarketPlaceToolTags,
  getMarketplaceToolVersions: mocks.getMarketplaceToolVersions,
  getMarketplaceDownloadURL: mocks.getMarketplaceDownloadURL,
  getMarketplaceToolDetail: mocks.getMarketplaceToolDetail
}));
vi.mock('@/web/core/plugin/admin/tool/api', () => ({
  getAdminSystemTools: mocks.getAdminSystemTools,
  putAdminUpdateSystemTool: mocks.putAdminUpdateSystemTool
}));
vi.mock('@/web/core/plugin/admin/moderation/api', () => ({
  getAdminModerationPluginList: mocks.getAdminModerationPluginList,
  postAdminDeleteModerationPlugin: mocks.postAdminDeleteModerationPlugin,
  postAdminRestoreModerationPlugin: mocks.postAdminRestoreModerationPlugin
}));
vi.mock('@/web/core/plugin/admin/externalDataset/api', () => ({
  getAdminExternalDatasetPluginList: mocks.getAdminExternalDatasetPluginList,
  postAdminDisableExternalDatasetPlugin: mocks.postAdminDisableExternalDatasetPlugin,
  postAdminRestoreExternalDatasetPlugin: mocks.postAdminRestoreExternalDatasetPlugin
}));
vi.mock('@/web/core/plugin/admin/api', () => ({
  intallPluginWithUrl: mocks.intallPluginWithUrl
}));
vi.mock('@/web/core/plugin/team/api', () => ({
  getTeamSystemPluginList: mocks.getTeamSystemPluginList,
  installTeamPluginWithUrl: mocks.installTeamPluginWithUrl,
  deleteTeamPlugin: mocks.deleteTeamPlugin
}));

import { ToolkitMarketplace } from '@/pageComponents/admin/config/tool/Marketplace';

const flushAsync = async (cycles = 4) => {
  for (let i = 0; i < cycles; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const makeTools = (count = 2) => ({
  total: count,
  list: Array.from({ length: count }, (_, idx) => {
    const id =
      count === 2 ? `tool-${idx === 0 ? 'a' : 'b'}` : `tool-${String(idx + 1).padStart(3, '0')}`;
    const label =
      count === 2 ? `Tool ${idx === 0 ? 'A' : 'B'}` : `Tool ${String(idx + 1).padStart(3, '0')}`;
    return {
      id,
      toolId: id,
      pluginId: id,
      type: 'tool' as const,
      version: '2.0.0',
      etag: `etag-${id}-2`,
      source: 'official',
      isToolset: false,
      hasSecret: false,
      name: { en: label },
      description: { en: `Desc ${label}` },
      icon: '',
      downloadCount: 10,
      downloadUrl: `https://mp.example.com/${id}.pkg`
    };
  })
});

const makeAdminInstalled = (versions: { a?: string; b?: string } = {}) => [
  {
    id: 'systemTool-tool-a',
    status: PluginStatusEnum.Normal,
    version: versions.a ?? '1.0.0',
    etag: versions.a === '2.0.0' ? 'etag-tool-a-2' : 'etag-tool-a-1',
    name: { en: 'Tool A' },
    intro: { en: 'Desc A' },
    avatar: '',
    author: 'FastGPT',
    tags: []
  },
  {
    id: 'systemTool-tool-b',
    status: PluginStatusEnum.Normal,
    version: versions.b ?? '1.0.0',
    etag: versions.b === '2.0.0' ? 'etag-tool-b-2' : 'etag-tool-b-1',
    name: { en: 'Tool B' },
    intro: { en: 'Desc B' },
    avatar: '',
    author: 'FastGPT',
    tags: []
  }
];

const findButtonByText = (text: string) =>
  Array.from(document.querySelectorAll('button')).find((el) => el.textContent?.includes(text));

const findVisibleBatchToggleButton = () => {
  const buttons = Array.from(document.querySelectorAll('button')).filter((el) =>
    el.textContent?.includes('app:toolkit_batch_install')
  );
  return buttons[buttons.length - 1];
};

const findCheckboxByAriaLabel = (label: string) =>
  document.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);

describe('ToolkitMarketplace (single-channel lock)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.resetAllMocks();
    mocks.router.query = {};
    mocks.getMarketplaceTools.mockResolvedValue(makeTools(2));
    mocks.getMarketPlaceToolTags.mockResolvedValue([]);
    mocks.getMarketplaceToolVersions.mockResolvedValue([
      { toolId: 'tool-a', version: '2.0.0', etag: 'etag-tool-a-2', type: 'tool' },
      { toolId: 'tool-b', version: '2.0.0', etag: 'etag-tool-b-2', type: 'tool' }
    ]);
    mocks.getAdminSystemTools.mockResolvedValue(makeAdminInstalled());
    mocks.getAdminModerationPluginList.mockResolvedValue([]);
    mocks.getAdminExternalDatasetPluginList.mockResolvedValue([]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const renderPage = async (mode: 'admin' | 'team' = 'admin') => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(ToolkitMarketplace, { mode })
        )
      );
    });
    await flushAsync(6);
  };

  it('preserves batch mode and zero selection when a filter round-trip occurs while submit is pending', async () => {
    const pendingInstall = createDeferred<{
      installed: Array<{ pluginId: string; version: string; etag: string }>;
      failed: never[];
    }>();
    mocks.intallPluginWithUrl.mockImplementationOnce(() => pendingInstall.promise);
    await renderPage('admin');

    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool A')?.click();
    });
    expect(document.body.textContent).toContain('common:selected_items:{"count":1}');

    const submitBtn = findButtonByText('app:toolkit_batch_update')!;
    await act(async () => {
      submitBtn.click();
    });
    await flushAsync(2);

    // Round-trip installed filter WHILE the batch submit POST is still pending.
    const uninstalledCheckbox = Array.from(document.querySelectorAll('label'))
      .find((l) => l.textContent?.includes('marketplace:toolkit_uninstalled_only'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      uninstalledCheckbox?.click();
    });
    await act(async () => {
      uninstalledCheckbox?.click();
    });
    expect(document.body.textContent).toContain('common:selected_items:{"count":0}');

    mocks.getAdminSystemTools.mockResolvedValueOnce(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));
    await act(async () => {
      pendingInstall.resolve({
        installed: [{ pluginId: 'systemTool-tool-a', version: '2.0.0', etag: 'etag-tool-a-2' }],
        failed: []
      });
    });
    await flushAsync(6);

    // Stale submit epoch must NOT exit batch mode or restore old selection.
    expect(mocks.intallPluginWithUrl).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('common:selected_items:{"count":0}');
  });

  it('shows unknown status banner and locks tab when plain 500 readback is missing ETag', async () => {
    mocks.intallPluginWithUrl.mockRejectedValueOnce({
      code: 500,
      message: 'Internal Server Error'
    });
    await renderPage('admin');

    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool A')?.click();
    });

    // Readback returns same version 2.0.0 but empty ETag -> NOT sufficient proof of replacement.
    mocks.getAdminSystemTools.mockResolvedValueOnce([
      {
        id: 'systemTool-tool-a',
        status: PluginStatusEnum.Normal,
        version: '2.0.0',
        etag: '',
        name: { en: 'Tool A' },
        intro: { en: 'Desc A' },
        avatar: '',
        author: 'FastGPT',
        tags: []
      },
      makeAdminInstalled()[1]
    ]);

    await act(async () => {
      findButtonByText('app:toolkit_batch_update')?.click();
    });
    await flushAsync(6);

    expect(document.body.textContent).toContain('app:toolkit_batch_status_unknown');
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(true);

    // Manual Refresh unlocks the tab.
    mocks.getAdminSystemTools.mockResolvedValueOnce(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));
    await act(async () => {
      findButtonByText('common:refresh')?.click();
    });
    await flushAsync(6);

    expect(document.body.textContent).not.toContain('app:toolkit_batch_status_unknown');
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(false);
  });

  it('enforces single-channel lock while a batch update is in flight', async () => {
    const pendingInstall = createDeferred<{
      installed: Array<{ pluginId: string; version: string; etag: string }>;
      failed: never[];
    }>();
    mocks.intallPluginWithUrl.mockImplementationOnce(() => pendingInstall.promise);
    await renderPage('admin');

    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool A')?.click();
    });
    await act(async () => {
      findButtonByText('app:toolkit_batch_update')?.click();
    });
    await flushAsync(3);

    // While pending, checkboxes are disabled and opening BatchUpdateDrawer disables its submit controls.
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(true);
    await act(async () => {
      findButtonByText('marketplace:toolkit_updatable')?.click();
    });
    await flushAsync(2);
    const drawerSubmit = findButtonByText('app:toolkit_update_selected');
    expect(drawerSubmit?.hasAttribute('disabled')).toBe(true);
    expect(mocks.intallPluginWithUrl).toHaveBeenCalledTimes(1);

    mocks.getAdminSystemTools.mockResolvedValueOnce(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));
    await act(async () => {
      pendingInstall.resolve({
        installed: [{ pluginId: 'systemTool-tool-a', version: '2.0.0', etag: 'etag-tool-a-2' }],
        failed: []
      });
    });
    await flushAsync(6);
    expect(mocks.intallPluginWithUrl).toHaveBeenCalledTimes(1);
  });

  it('isolates externalDataset partial read failure, locks only that tab, and recovers on manual refresh', async () => {
    mocks.router.query = { type: 'externalDataset' };
    mocks.getMarketplaceTools.mockResolvedValue({
      total: 1,
      list: [
        {
          id: 'dify-kb',
          toolId: 'dify-kb',
          pluginId: 'dify-kb',
          type: 'externalDataset',
          version: '2.0.0',
          etag: 'etag-dify-2',
          source: 'official',
          isToolset: false,
          hasSecret: false,
          name: { en: 'Dify KB' },
          description: { en: 'Dify' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'https://mp.example.com/dify-kb.pkg'
        }
      ]
    });
    mocks.getMarketplaceToolVersions.mockResolvedValue([
      { toolId: 'dify-kb', version: '2.0.0', etag: 'etag-dify-2', type: 'externalDataset' }
    ]);
    mocks.getAdminExternalDatasetPluginList.mockRejectedValueOnce(new Error('ext down'));

    await renderPage('admin');
    expect(document.body.textContent).toContain('common:load_failed');

    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    expect(findCheckboxByAriaLabel('Dify KB')?.disabled).toBe(true);

    // Recover via Refresh button.
    mocks.getAdminExternalDatasetPluginList.mockResolvedValueOnce([
      {
        pluginId: 'dify-kb',
        installationStatus: 'active',
        version: '1.0.0',
        etag: 'etag-dify-1',
        name: { en: 'Dify KB' },
        description: { en: 'Dify' },
        avatar: '',
        referencedDatasetCount: 2
      }
    ]);
    await act(async () => {
      findButtonByText('common:refresh')?.click();
    });
    await flushAsync(6);
    expect(document.body.textContent).not.toContain('common:load_failed');
    expect(findCheckboxByAriaLabel('Dify KB')?.disabled).toBe(false);
  });

  it('locks active tab with refresh-failed banner after post-write refresh failure and unlocks on refresh', async () => {
    mocks.intallPluginWithUrl.mockResolvedValueOnce({
      installed: [{ pluginId: 'systemTool-tool-a', version: '2.0.0', etag: 'etag-tool-a-2' }],
      failed: []
    });
    await renderPage('admin');

    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool A')?.click();
    });
    mocks.getAdminSystemTools.mockRejectedValueOnce(new Error('readback failed'));

    await act(async () => {
      findButtonByText('app:toolkit_batch_update')?.click();
    });
    await flushAsync(6);

    expect(document.body.textContent).toContain('app:toolkit_batch_refresh_failed');
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(true);

    mocks.getAdminSystemTools.mockResolvedValueOnce(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));
    await act(async () => {
      findButtonByText('common:refresh')?.click();
    });
    await flushAsync(6);

    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(false);
  });

  it('splits 101 team plugins into 50+50+1 chunks and keeps failed + unexecuted items selected on definite chunk 2 rejection', async () => {
    mocks.getMarketplaceTools.mockResolvedValue(makeTools(101));
    mocks.getTeamSystemPluginList.mockResolvedValue([]);
    mocks.getMarketplaceToolVersions.mockResolvedValue([]);
    mocks.installTeamPluginWithUrl
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ code: 400, message: 'chunk 2 rejected' });

    await renderPage('team');
    await act(async () => {
      findVisibleBatchToggleButton()?.click();
    });
    const selectAllInput = Array.from(document.querySelectorAll('label'))
      .find((l) => l.textContent?.includes('common:select_all_filtered'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      selectAllInput?.click();
    });
    expect(document.body.textContent).toContain('common:selected_items:{"count":101}');

    const installButtons = Array.from(document.querySelectorAll('button')).filter((el) =>
      el.textContent?.includes('app:toolkit_batch_install')
    );
    await act(async () => {
      installButtons[installButtons.length - 1]?.click();
    });
    await flushAsync(8);

    expect(mocks.installTeamPluginWithUrl).toHaveBeenCalledTimes(2);
    expect(
      (mocks.installTeamPluginWithUrl.mock.calls[0][0] as { plugins: unknown[] }).plugins
    ).toHaveLength(50);
    expect(
      (mocks.installTeamPluginWithUrl.mock.calls[1][0] as { plugins: unknown[] }).plugins
    ).toHaveLength(50);
    // Remaining 51 items (chunk 2 failed + chunk 3 unexecuted) stay selected for retry.
    expect(document.body.textContent).toContain('common:selected_items:{"count":51}');
  });
});
