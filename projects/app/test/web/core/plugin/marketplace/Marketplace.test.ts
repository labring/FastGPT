// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '@fastgpt/web/styles/theme';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { extractToolIdsFromBatchDownloadUrl } from '@fastgpt/global/core/plugin/marketplace/utils';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const createDeferred = <T>(): Deferred<T> => {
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

vi.mock('next/router', () => ({
  useRouter: () => mocks.router
}));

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

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({
    toast: mocks.toast
  })
}));

vi.mock('@fastgpt/web/hooks/useCopyData', () => ({
  useCopyData: () => ({
    copyData: vi.fn()
  })
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: {
      marketplaceUrl: 'https://mp.example.com'
    }
  })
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

const makeMarketplaceList = () => ({
  total: 2,
  list: [
    {
      id: 'tool-a',
      toolId: 'tool-a',
      pluginId: 'tool-a',
      type: 'tool' as const,
      version: '2.0.0',
      etag: 'etag-a-2',
      source: 'official',
      isToolset: false,
      hasSecret: false,
      name: { en: 'Tool A' },
      description: { en: 'Desc A' },
      icon: '',
      downloadCount: 10,
      downloadUrl: 'https://mp.example.com/tool-a.pkg'
    },
    {
      id: 'tool-b',
      toolId: 'tool-b',
      pluginId: 'tool-b',
      type: 'tool' as const,
      version: '2.0.0',
      etag: 'etag-b-2',
      source: 'official',
      isToolset: false,
      hasSecret: false,
      name: { en: 'Tool B' },
      description: { en: 'Desc B' },
      icon: '',
      downloadCount: 10,
      downloadUrl: 'https://mp.example.com/tool-b.pkg'
    }
  ]
});

const makeAdminInstalled = (versions: { a?: string; b?: string } = {}) => [
  {
    id: 'systemTool-tool-a',
    status: PluginStatusEnum.Normal,
    version: versions.a ?? '1.0.0',
    etag: versions.a === '2.0.0' ? 'etag-a-2' : 'etag-a-1',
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
    etag: versions.b === '2.0.0' ? 'etag-b-2' : 'etag-b-1',
    name: { en: 'Tool B' },
    intro: { en: 'Desc B' },
    avatar: '',
    author: 'FastGPT',
    tags: []
  }
];

const makeTeamInstalled = (versions: { a?: string; b?: string } = {}) => [
  {
    id: 'systemTool-tool-a',
    status: PluginStatusEnum.Normal,
    source: 'teamId:team-1',
    teamInstallStatus: 'installed',
    installedVersion: versions.a ?? '1.0.0',
    installedEtag: versions.a === '2.0.0' ? 'etag-a-2' : 'etag-a-1',
    version: versions.a ?? '1.0.0',
    etag: versions.a === '2.0.0' ? 'etag-a-2' : 'etag-a-1',
    name: { en: 'Tool A' },
    intro: { en: 'Desc A' },
    avatar: '',
    author: 'FastGPT',
    tags: []
  },
  {
    id: 'systemTool-tool-b',
    status: PluginStatusEnum.Normal,
    source: 'teamId:team-1',
    teamInstallStatus: 'installed',
    installedVersion: versions.b ?? '1.0.0',
    installedEtag: versions.b === '2.0.0' ? 'etag-b-2' : 'etag-b-1',
    version: versions.b ?? '1.0.0',
    etag: versions.b === '2.0.0' ? 'etag-b-2' : 'etag-b-1',
    name: { en: 'Tool B' },
    intro: { en: 'Desc B' },
    avatar: '',
    author: 'FastGPT',
    tags: []
  }
];

const extractSubmittedToolIds = (mode: 'admin' | 'team', callArgs: unknown[]): string[] => {
  if (mode === 'team') {
    const payload = callArgs[0] as { plugins: Array<{ pluginId: string }> };
    return payload.plugins.map((item) => item.pluginId);
  }
  const payload = callArgs[0] as { downloadUrls: string[] };
  return payload.downloadUrls.flatMap((url) => {
    const zipIds = extractToolIdsFromBatchDownloadUrl(url);
    if (zipIds) return zipIds;
    const match = /\/([^/?]+)\.pkg/.exec(url);
    return match ? [match[1]] : [];
  });
};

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

describe('ToolkitMarketplace integration guards', () => {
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
    mocks.getMarketplaceTools.mockResolvedValue(makeMarketplaceList());
    mocks.getMarketPlaceToolTags.mockResolvedValue([]);
    mocks.getMarketplaceToolVersions.mockResolvedValue([
      { toolId: 'tool-a', version: '2.0.0', etag: 'etag-a-2', type: 'tool' },
      { toolId: 'tool-b', version: '2.0.0', etag: 'etag-b-2', type: 'tool' }
    ]);
    mocks.getMarketplaceDownloadURL.mockImplementation(
      async ({ toolId }: { toolId: string }) => `https://mp.example.com/${toolId}.pkg`
    );
    mocks.getMarketplaceToolDetail.mockResolvedValue({ tools: [] });
    mocks.getAdminSystemTools.mockResolvedValue(makeAdminInstalled());
    mocks.getAdminModerationPluginList.mockResolvedValue([
      {
        pluginId: 'mod-m',
        name: 'Mod M',
        version: '1.0.0',
        etag: 'etag-m-1',
        deleted: false,
        enabled: true
      }
    ]);
    mocks.getAdminExternalDatasetPluginList.mockResolvedValue([]);
    mocks.getTeamSystemPluginList.mockResolvedValue(makeTeamInstalled());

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

  const mountPage = async (mode: 'admin' | 'team') => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(ToolkitMarketplace, { mode })
        )
      );
    });
    await flushAsync();
  };

  describe.each(['admin', 'team'] as const)('cross-entry in-flight mutex (%s)', (mode) => {
    const getInstallMock = () =>
      mode === 'admin' ? mocks.intallPluginWithUrl : mocks.installTeamPluginWithUrl;

    it('blocks duplicate submission of A from BatchUpdateDrawer while list batch POST hangs, while allowing B to submit independently', async () => {
      const firstPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      const secondPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      getInstallMock()
        .mockImplementationOnce(() => firstPost.promise)
        .mockImplementationOnce(() => secondPost.promise);

      await mountPage(mode);

      // Enter batch mode, select ONLY Tool A, submit -> POST #1 hangs.
      await act(async () => {
        findVisibleBatchToggleButton()!.click();
      });
      await act(async () => {
        findCheckboxByAriaLabel('Tool A')!.click();
      });
      await act(async () => {
        findButtonByText('app:toolkit_batch_update')!.click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(1);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[0])).toEqual(['tool-a']);

      // Open BatchUpdateDrawer while POST #1 is still hanging.
      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      const drawer = document.querySelector('[role="dialog"]');
      expect(drawer).toBeTruthy();
      const drawerCheckboxes = Array.from(
        drawer!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      // Tool A checkbox disabled, Tool B enabled, Select All enabled.
      expect(drawerCheckboxes[0].disabled).toBe(true);
      expect(drawerCheckboxes[1].disabled).toBe(false);
      expect(drawerCheckboxes[2].disabled).toBe(false);

      // Click Select All in drawer -> selects ONLY B (count: 1) and submits ONLY B.
      await act(async () => {
        drawerCheckboxes[2].click();
      });
      const drawerSubmit = Array.from(drawer!.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      );
      expect(drawerSubmit?.textContent).toBe('app:toolkit_update_selected:{"count":1}');

      await act(async () => {
        drawerSubmit!.click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(2);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-b']);

      // Settle both POSTs cleanly.
      firstPost.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
      secondPost.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
      await flushAsync();
    });

    it('blocks duplicate submission of A from BatchUpdateDrawer while single-card update of A hangs, while allowing B independently', async () => {
      const firstPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      const secondPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      getInstallMock()
        .mockImplementationOnce(() => firstPost.promise)
        .mockImplementationOnce(() => secondPost.promise);

      await mountPage(mode);

      // Click single-card Update button on Tool A (first card's update button) -> POST #1 hangs.
      const cardUpdateButtons = Array.from(document.querySelectorAll('button')).filter((el) =>
        el.classList.contains('update-button')
      );
      expect(cardUpdateButtons).toHaveLength(2);
      await act(async () => {
        cardUpdateButtons[0].click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(1);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[0])).toEqual(['tool-a']);

      // Open BatchUpdateDrawer while single-card update of A hangs -> Select All selects ONLY B and submits ONLY B.
      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      const drawer = document.querySelector('[role="dialog"]')!;
      const drawerCheckboxes = Array.from(
        drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      expect(drawerCheckboxes[0].disabled).toBe(true);
      expect(drawerCheckboxes[1].disabled).toBe(false);

      await act(async () => {
        drawerCheckboxes[2].click();
      });
      const drawerSubmit = Array.from(drawer.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;
      expect(drawerSubmit.textContent).toBe('app:toolkit_update_selected:{"count":1}');

      await act(async () => {
        drawerSubmit.click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(2);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-b']);

      firstPost.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
      secondPost.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
      await flushAsync();
    });

    it('blocks duplicate submission of A from main list & drawer detail after drawer submits A and hangs, while allowing B independently', async () => {
      const firstPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      const secondPost = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      getInstallMock()
        .mockImplementationOnce(() => firstPost.promise)
        .mockImplementationOnce(() => secondPost.promise);

      await mountPage(mode);

      // Open BatchUpdateDrawer, select ONLY A, submit -> POST #1 hangs.
      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      const drawer = document.querySelector('[role="dialog"]')!;
      const drawerCheckboxes = Array.from(
        drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      await act(async () => {
        drawerCheckboxes[0].click();
      });
      const drawerSubmit = Array.from(drawer.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;
      await act(async () => {
        drawerSubmit.click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(1);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[0])).toEqual(['tool-a']);

      // While A is hanging, click Tool A inside drawer to open detail view -> Update button must be disabled.
      const detailOpenA = Array.from(drawer.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('Tool A')
      )!;
      await act(async () => {
        detailOpenA.click();
      });
      await flushAsync(2);

      const detailUpdateBtn = Array.from(drawer.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:custom_plugin_update')
      )!;
      expect(detailUpdateBtn.disabled).toBe(true);
      await act(async () => {
        detailUpdateBtn.click();
      });
      expect(getInstallMock()).toHaveBeenCalledTimes(1);

      // Close drawer via back + close, then on main list enter batch mode -> A must be disabled, Select All submits ONLY B.
      const clickDrawerHeaderIcon = async () => {
        const icons = Array.from(drawer.querySelectorAll('header [data-testid="icon"]'));
        const target = icons.at(-1)?.parentElement;
        expect(target).toBeTruthy();
        await act(async () => {
          target!.click();
        });
        await flushAsync(2);
      };
      await clickDrawerHeaderIcon();
      await clickDrawerHeaderIcon();

      // Back on main list (normal mode): Tool A has no active single-card Update button; only Tool B does.
      const singleCardUpdateButtons = Array.from(document.querySelectorAll('button')).filter((el) =>
        el.classList.contains('update-button')
      );
      expect(singleCardUpdateButtons).toHaveLength(1);

      await act(async () => {
        findVisibleBatchToggleButton()!.click();
      });
      expect(findCheckboxByAriaLabel('Tool A')?.disabled).toBe(true);
      expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(false);

      await act(async () => {
        findCheckboxByAriaLabel('Tool B')!.click();
      });
      await act(async () => {
        findButtonByText('app:toolkit_batch_update')!.click();
      });
      await flushAsync(2);

      expect(getInstallMock()).toHaveBeenCalledTimes(2);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-b']);

      firstPost.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
      secondPost.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
      await flushAsync();
    });

    it.each(['b-rejects-first', 'a-rejects-first'] as const)(
      'keeps drawer open and preserves failed row, retry, and selection during parallel submit (%s)',
      async (order) => {
        const postA = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
        const postB = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
        getInstallMock()
          .mockImplementationOnce(() => postA.promise)
          .mockImplementationOnce(() => postB.promise)
          .mockResolvedValueOnce({
            installed: [
              {
                pluginId: order === 'b-rejects-first' ? 'tool-b' : 'tool-a'
              }
            ],
            failed: []
          });

        const getListMock = () =>
          mode === 'admin' ? mocks.getAdminSystemTools : mocks.getTeamSystemPluginList;
        const makeInstalled = (versions: { a?: string; b?: string }) =>
          mode === 'admin' ? makeAdminInstalled(versions) : makeTeamInstalled(versions);

        // Initial load, post-A readback (A updated), retry readback (both updated).
        getListMock()
          .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
          .mockResolvedValueOnce(
            makeInstalled(
              order === 'b-rejects-first' ? { a: '2.0.0', b: '1.0.0' } : { a: '1.0.0', b: '2.0.0' }
            )
          )
          .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '2.0.0' }));

        await mountPage(mode);

        await act(async () => {
          findButtonByText('marketplace:toolkit_updatable')!.click();
        });
        await flushAsync(2);

        const drawer = document.querySelector('[role="dialog"]')!;
        const getDrawerSubmit = () =>
          Array.from(drawer.querySelectorAll('button')).find((el) =>
            el.textContent?.includes('app:toolkit_update_selected')
          )!;

        // Submit A (hangs).
        let checkboxes = Array.from(
          drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
        );
        await act(async () => {
          checkboxes[0].click();
        });
        await act(async () => {
          getDrawerSubmit().click();
        });
        await flushAsync(2);

        // Submit B (hangs).
        checkboxes = Array.from(
          drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
        );
        await act(async () => {
          checkboxes[1].click();
        });
        await act(async () => {
          getDrawerSubmit().click();
        });
        await flushAsync(2);

        expect(getInstallMock()).toHaveBeenCalledTimes(2);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[0])).toEqual(['tool-a']);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-b']);

        const userError = {
          code: 500,
          statusText: 'error',
          errorType: 'UserError',
          message: 'Package rejected'
        };

        if (order === 'b-rejects-first') {
          postB.reject(userError);
          await flushAsync();
          postA.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
          await flushAsync();
        } else {
          postA.reject(userError);
          await flushAsync();
          postB.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
          await flushAsync();
        }

        // Drawer MUST stay open with failed row status, count=1, and retry sends ONLY the failed ID.
        expect(document.querySelector('[role="dialog"]')).toBeTruthy();
        expect(drawer.textContent).toContain('app:toolkit_update_failed');
        expect(getDrawerSubmit().textContent).toBe('app:toolkit_update_selected:{"count":1}');

        await act(async () => {
          getDrawerSubmit().click();
        });
        await flushAsync();

        expect(getInstallMock()).toHaveBeenCalledTimes(3);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[2])).toEqual([
          order === 'b-rejects-first' ? 'tool-b' : 'tool-a'
        ]);
        // All succeeded control -> drawer auto-closes cleanly.
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      }
    );

    it('keeps drawer open with newly checked B when A succeeds, both in-place and after close/reopen', async () => {
      const postA1 = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      const postA2 = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
      getInstallMock()
        .mockImplementationOnce(() => postA1.promise)
        .mockImplementationOnce(() => postA2.promise);

      const getListMock = () =>
        mode === 'admin' ? mocks.getAdminSystemTools : mocks.getTeamSystemPluginList;
      const makeInstalled = (versions: { a?: string; b?: string }) =>
        mode === 'admin' ? makeAdminInstalled(versions) : makeTeamInstalled(versions);

      getListMock()
        .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
        .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '1.0.0' }));

      await mountPage(mode);

      // Case 1: hang A -> check B (no 2nd submit) -> A succeeds -> drawer stays open with count=1.
      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      let drawer = document.querySelector('[role="dialog"]')!;
      let checkboxes = Array.from(
        drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      await act(async () => {
        checkboxes[0].click();
      });
      await act(async () => {
        Array.from(drawer.querySelectorAll('button'))
          .find((el) => el.textContent?.includes('app:toolkit_update_selected'))!
          .click();
      });
      await flushAsync(2);

      checkboxes = Array.from(drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      await act(async () => {
        checkboxes[1].click();
      });
      postA1.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
      await flushAsync();

      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
      expect(
        Array.from(drawer.querySelectorAll('button')).find((el) =>
          el.textContent?.includes('app:toolkit_update_selected')
        )?.textContent
      ).toBe('app:toolkit_update_selected:{"count":1}');

      // Reset for Case 2: hang A -> close drawer -> reopen drawer -> check B -> A succeeds -> reopened drawer stays open with count=1.
      await act(async () => {
        root.unmount();
      });
      container.innerHTML = '';
      root = createRoot(container);
      getListMock().mockReset();
      getListMock()
        .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
        .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '1.0.0' }));

      await mountPage(mode);
      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      drawer = document.querySelector('[role="dialog"]')!;
      checkboxes = Array.from(drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      await act(async () => {
        checkboxes[0].click();
      });
      await act(async () => {
        Array.from(drawer.querySelectorAll('button'))
          .find((el) => el.textContent?.includes('app:toolkit_update_selected'))!
          .click();
      });
      await flushAsync(2);

      const closeIcon = Array.from(drawer.querySelectorAll('header [data-testid="icon"]')).at(
        -1
      )?.parentElement;
      await act(async () => {
        closeIcon!.click();
      });
      await flushAsync(2);
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await act(async () => {
        findButtonByText('marketplace:toolkit_updatable')!.click();
      });
      await flushAsync(2);

      drawer = document.querySelector('[role="dialog"]')!;
      checkboxes = Array.from(drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      await act(async () => {
        checkboxes[1].click();
      });
      postA2.resolve({ installed: [{ pluginId: 'tool-a' }], failed: [] });
      await flushAsync();

      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
      expect(
        Array.from(drawer.querySelectorAll('button')).find((el) =>
          el.textContent?.includes('app:toolkit_update_selected')
        )?.textContent
      ).toBe('app:toolkit_update_selected:{"count":1}');
    });

    it.each(['a-rejects-first', 'b-succeeds-first'] as const)(
      'keeps main list batch bar open with failed A selected across parallel submit (%s)',
      async (order) => {
        const postA = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
        const postB = createDeferred<{ installed: Array<{ pluginId: string }>; failed: [] }>();
        getInstallMock()
          .mockImplementationOnce(() => postA.promise)
          .mockImplementationOnce(() => postB.promise)
          .mockResolvedValueOnce({ installed: [{ pluginId: 'tool-a' }], failed: [] });

        const getListMock = () =>
          mode === 'admin' ? mocks.getAdminSystemTools : mocks.getTeamSystemPluginList;
        const makeInstalled = (versions: { a?: string; b?: string }) =>
          mode === 'admin' ? makeAdminInstalled(versions) : makeTeamInstalled(versions);

        getListMock()
          .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
          .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '2.0.0' }))
          .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '2.0.0' }));

        await mountPage(mode);

        await act(async () => {
          findVisibleBatchToggleButton()!.click();
        });
        await act(async () => {
          findCheckboxByAriaLabel('Tool A')!.click();
        });
        await act(async () => {
          findButtonByText('app:toolkit_batch_update')!.click();
        });
        await flushAsync(2);

        await act(async () => {
          findCheckboxByAriaLabel('Tool B')!.click();
        });
        await act(async () => {
          findButtonByText('app:toolkit_batch_update')!.click();
        });
        await flushAsync(2);

        expect(getInstallMock()).toHaveBeenCalledTimes(2);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[0])).toEqual(['tool-a']);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-b']);

        const userError = {
          code: 500,
          statusText: 'error',
          errorType: 'UserError',
          message: 'A rejected'
        };

        if (order === 'a-rejects-first') {
          postA.reject(userError);
          await flushAsync();
          postB.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
          await flushAsync();
        } else {
          postB.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
          await flushAsync();
          postA.reject(userError);
          await flushAsync();
        }

        // Batch bar MUST stay visible with ONLY Tool A selected (count=1).
        expect(document.body.textContent).toContain('common:selected_items:{"count":1}');
        expect(findCheckboxByAriaLabel('Tool A')?.checked).toBe(true);

        // Retry sends ONLY Tool A and exits batch mode once fully succeeded.
        await act(async () => {
          findButtonByText('app:toolkit_batch_update')!.click();
        });
        await flushAsync();

        expect(getInstallMock()).toHaveBeenCalledTimes(3);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[2])).toEqual(['tool-a']);
        expect(document.body.textContent).not.toContain('common:selected_items');
      }
    );

    it.each([
      {
        entry: 'list' as const,
        order: 'a-fails-first' as const,
        failureMode: 'user-error' as const
      },
      {
        entry: 'list' as const,
        order: 'b-refresh-fails-first' as const,
        failureMode: 'failed-detail' as const
      },
      {
        entry: 'drawer' as const,
        order: 'a-fails-first' as const,
        failureMode: 'failed-detail' as const
      },
      {
        entry: 'drawer' as const,
        order: 'b-refresh-fails-first' as const,
        failureMode: 'user-error' as const
      }
    ])(
      'keeps definite-failed A retryable when parallel B succeeds and tool refresh fails ($entry, $order, $failureMode)',
      async ({ entry, order, failureMode }) => {
        const postA = createDeferred<{
          installed: Array<{ pluginId: string }>;
          failed: Array<{ url: string; reason: { en: string } }>;
        }>();
        const postB = createDeferred<{
          installed: Array<{ pluginId: string }>;
          failed: Array<{ url: string; reason: { en: string } }>;
        }>();
        getInstallMock()
          .mockImplementationOnce(() => postA.promise)
          .mockImplementationOnce(() => postB.promise)
          .mockResolvedValueOnce({ installed: [{ pluginId: 'tool-a' }], failed: [] });

        const getListMock = () =>
          mode === 'admin' ? mocks.getAdminSystemTools : mocks.getTeamSystemPluginList;
        const makeInstalled = (versions: { a?: string; b?: string }) =>
          mode === 'admin' ? makeAdminInstalled(versions) : makeTeamInstalled(versions);

        // Initial load succeeds; B's post-write tool refresh fails (moderation still succeeds for admin); retry succeeds.
        getListMock()
          .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
          .mockRejectedValueOnce(new Error('tool list refresh down'))
          .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '2.0.0' }));

        await mountPage(mode);

        const settleFailureA = () => {
          if (failureMode === 'user-error') {
            postA.reject({
              code: 500,
              statusText: 'error',
              errorType: 'UserError',
              message: 'A rejected'
            });
          } else {
            postA.resolve({
              installed: [],
              failed: [
                {
                  url: 'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a&type=tool',
                  reason: { en: 'A package invalid' }
                }
              ]
            });
          }
        };

        if (entry === 'list') {
          await act(async () => {
            findVisibleBatchToggleButton()!.click();
          });
          await act(async () => {
            findCheckboxByAriaLabel('Tool A')!.click();
          });
          await act(async () => {
            findButtonByText('app:toolkit_batch_update')!.click();
          });
          await flushAsync(2);

          await act(async () => {
            findCheckboxByAriaLabel('Tool B')!.click();
          });
          await act(async () => {
            findButtonByText('app:toolkit_batch_update')!.click();
          });
          await flushAsync(2);
        } else {
          await act(async () => {
            findButtonByText('marketplace:toolkit_updatable')!.click();
          });
          await flushAsync(2);
          const drawer = document.querySelector('[role="dialog"]')!;
          const getDrawerSubmit = () =>
            Array.from(drawer.querySelectorAll('button')).find((el) =>
              el.textContent?.includes('app:toolkit_update_selected')
            )!;

          let checkboxes = Array.from(
            drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
          );
          await act(async () => {
            checkboxes[0].click();
          });
          await act(async () => {
            getDrawerSubmit().click();
          });
          await flushAsync(2);

          checkboxes = Array.from(
            drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
          );
          await act(async () => {
            checkboxes[1].click();
          });
          await act(async () => {
            getDrawerSubmit().click();
          });
          await flushAsync(2);
        }

        if (order === 'a-fails-first') {
          settleFailureA();
          await flushAsync();
          postB.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
          await flushAsync();
        } else {
          postB.resolve({ installed: [{ pluginId: 'tool-b' }], failed: [] });
          await flushAsync();
          settleFailureA();
          await flushAsync();
        }

        expect(document.body.textContent).toContain('app:toolkit_batch_refresh_failed');

        if (entry === 'list') {
          // A stays selectable and checked (count=1); B stays blocked (written-unverified).
          expect(document.body.textContent).toContain('common:selected_items:{"count":1}');
          expect(findCheckboxByAriaLabel('Tool A')?.disabled).toBe(false);
          expect(findCheckboxByAriaLabel('Tool A')?.checked).toBe(true);
          expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(true);

          await act(async () => {
            findButtonByText('app:toolkit_batch_update')!.click();
          });
          await flushAsync();
        } else {
          const drawer = document.querySelector('[role="dialog"]')!;
          const getDrawerSubmit = () =>
            Array.from(drawer.querySelectorAll('button')).find((el) =>
              el.textContent?.includes('app:toolkit_update_selected')
            )!;

          // Drawer MUST still show Tool A with failure status & count=1, and MUST hide Tool B.
          expect(drawer.textContent).toContain('Tool A');
          expect(drawer.textContent).not.toContain('Tool B');
          expect(drawer.textContent).toContain('app:toolkit_update_failed');
          expect(getDrawerSubmit().textContent).toBe('app:toolkit_update_selected:{"count":1}');
          expect(getDrawerSubmit().disabled).toBe(false);

          await act(async () => {
            getDrawerSubmit().click();
          });
          await flushAsync();
        }

        expect(getInstallMock()).toHaveBeenCalledTimes(3);
        expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[2])).toEqual(['tool-a']);
      }
    );

    it('same-batch control: keeps definite-failed A retryable when B succeeds and tool refresh fails', async () => {
      getInstallMock()
        .mockResolvedValueOnce({
          installed: [{ pluginId: 'tool-b' }],
          failed: [
            {
              url: 'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a%2Ctool-b&type=tool',
              reason: { en: 'A rejected' }
            }
          ]
        })
        .mockResolvedValueOnce({ installed: [{ pluginId: 'tool-a' }], failed: [] });

      const getListMock = () =>
        mode === 'admin' ? mocks.getAdminSystemTools : mocks.getTeamSystemPluginList;
      const makeInstalled = (versions: { a?: string; b?: string }) =>
        mode === 'admin' ? makeAdminInstalled(versions) : makeTeamInstalled(versions);

      getListMock()
        .mockResolvedValueOnce(makeInstalled({ a: '1.0.0', b: '1.0.0' }))
        .mockRejectedValueOnce(new Error('tool list refresh down'))
        .mockResolvedValueOnce(makeInstalled({ a: '2.0.0', b: '2.0.0' }));

      await mountPage(mode);

      await act(async () => {
        findVisibleBatchToggleButton()!.click();
      });
      await act(async () => {
        findCheckboxByAriaLabel('Tool A')!.click();
      });
      await act(async () => {
        findCheckboxByAriaLabel('Tool B')!.click();
      });
      await act(async () => {
        findButtonByText('app:toolkit_batch_update')!.click();
      });
      await flushAsync();

      expect(document.body.textContent).toContain('common:selected_items:{"count":1}');
      expect(findCheckboxByAriaLabel('Tool A')?.disabled).toBe(false);
      expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(true);

      await act(async () => {
        findButtonByText('app:toolkit_batch_update')!.click();
      });
      await flushAsync();

      expect(getInstallMock()).toHaveBeenCalledTimes(2);
      expect(extractSubmittedToolIds(mode, getInstallMock().mock.calls[1])).toEqual(['tool-a']);
    });
  });

  it('preserves failed tool tab cache during admin partial read so B stays in update-retry mode across filter, list, and drawer', async () => {
    mocks.intallPluginWithUrl
      .mockResolvedValueOnce({
        installed: [{ pluginId: 'systemTool-tool-a', version: '2.0.0', etag: 'etag-a-2' }],
        failed: [
          {
            url: 'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a%2Ctool-b&type=tool',
            reason: { en: 'Package rejected' }
          }
        ]
      })
      .mockResolvedValueOnce({
        installed: [],
        failed: [
          {
            url: 'https://mp.example.com/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-b&type=tool',
            reason: { en: 'Package still rejected' }
          }
        ]
      });

    // Initial load succeeds; post-write refresh fails ONLY tool list while moderation succeeds; manual recovery succeeds.
    mocks.getAdminSystemTools
      .mockResolvedValueOnce(makeAdminInstalled())
      .mockRejectedValueOnce(new Error('tool list down'))
      .mockResolvedValueOnce(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));

    await mountPage('admin');

    // Open BatchUpdateDrawer, select all (A & B), submit.
    await act(async () => {
      findButtonByText('marketplace:toolkit_updatable')!.click();
    });
    await flushAsync(2);

    const drawer = document.querySelector('[role="dialog"]')!;
    const selectAll = Array.from(
      drawer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    )[2];
    await act(async () => {
      selectAll.click();
    });
    const submitBtn = Array.from(drawer.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    )!;
    await act(async () => {
      submitBtn.click();
    });
    await flushAsync();

    // Drawer must still list Tool B (NOT empty!) with count = 1, and MUST NOT include A.
    expect(drawer.textContent).not.toContain('Tool A');
    expect(drawer.textContent).toContain('Tool B');
    const drawerSubmitAfterPartial = Array.from(drawer.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    );
    expect(drawerSubmitAfterPartial?.textContent).toBe('app:toolkit_update_selected:{"count":1}');

    // Retrying from BatchUpdateDrawer submits ONLY Tool B (never Tool A).
    await act(async () => {
      drawerSubmitAfterPartial!.click();
    });
    await flushAsync();
    expect(mocks.intallPluginWithUrl).toHaveBeenCalledTimes(2);
    expect(extractSubmittedToolIds('admin', mocks.intallPluginWithUrl.mock.calls[1])).toEqual([
      'tool-b'
    ]);

    // Close drawer and check main list banner, uninstalled-only filter, and batch mode label.
    const closeIcon = Array.from(drawer.querySelectorAll('header [data-testid="icon"]')).at(
      -1
    )?.parentElement;
    expect(closeIcon).toBeTruthy();
    await act(async () => {
      closeIcon!.click();
    });
    await flushAsync(2);

    expect(document.body.textContent).toContain('app:toolkit_batch_refresh_failed');

    // Enter batch mode: A is disabled (written-unverified), B is selectable and action button says UPDATE (not INSTALL!).
    await act(async () => {
      findVisibleBatchToggleButton()!.click();
    });
    expect(findCheckboxByAriaLabel('Tool A')?.disabled).toBe(true);
    expect(findCheckboxByAriaLabel('Tool B')?.disabled).toBe(false);
    await act(async () => {
      findCheckboxByAriaLabel('Tool B')!.click();
    });
    expect(findButtonByText('app:toolkit_batch_update')).toBeTruthy();

    // Toggle "uninstalled only": neither A nor B should appear.
    const uninstalledCheckbox = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ).find((el) =>
      el.closest('label')?.textContent?.includes('marketplace:toolkit_uninstalled_only')
    )!;
    await act(async () => {
      uninstalledCheckbox.click();
    });
    await flushAsync(2);
    expect(findCheckboxByAriaLabel('Tool A')).toBeNull();
    expect(findCheckboxByAriaLabel('Tool B')).toBeNull();

    // Uncheck uninstalled-only and click manual Refresh -> recovers cleanly with only B updatable.
    await act(async () => {
      uninstalledCheckbox.click();
    });
    await act(async () => {
      findButtonByText('common:refresh')!.click();
    });
    await flushAsync();

    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');
    expect(findButtonByText('marketplace:toolkit_updatable (1)')).toBeTruthy();
  });

  it('shows loading while post-write readback hangs (single & batch), none on success, and unknown (never refresh-failed) after plain 500 with stale readback', async () => {
    const pendingSingleRefresh = createDeferred<ReturnType<typeof makeAdminInstalled>>();
    const pendingBatchRefresh = createDeferred<ReturnType<typeof makeAdminInstalled>>();
    mocks.getAdminSystemTools
      .mockResolvedValueOnce(makeAdminInstalled())
      .mockImplementationOnce(() => pendingSingleRefresh.promise)
      .mockImplementationOnce(() => pendingBatchRefresh.promise);
    mocks.intallPluginWithUrl
      .mockResolvedValueOnce({
        installed: [{ pluginId: 'systemTool-tool-a', version: '2.0.0', etag: 'etag-a-2' }],
        failed: []
      })
      .mockResolvedValueOnce({
        installed: [{ pluginId: 'systemTool-tool-b', version: '2.0.0', etag: 'etag-b-2' }],
        failed: []
      });

    await mountPage('admin');

    // 1. Single-card update on Tool A -> POST finishes, readback hangs -> Loading banner, NEVER refresh-failed!
    const cardUpdateButtons = Array.from(document.querySelectorAll('button')).filter((el) =>
      el.classList.contains('update-button')
    );
    await act(async () => {
      cardUpdateButtons[0].click();
    });
    await flushAsync(2);

    expect(document.body.textContent).toContain('common:Loading');
    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');

    pendingSingleRefresh.resolve(makeAdminInstalled({ a: '2.0.0', b: '1.0.0' }));
    await flushAsync();

    expect(document.body.textContent).not.toContain('common:Loading');
    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');

    // 2. Batch update on Tool B -> POST finishes, readback hangs -> Loading banner, NEVER refresh-failed!
    await act(async () => {
      findVisibleBatchToggleButton()!.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool B')!.click();
    });
    await act(async () => {
      findButtonByText('app:toolkit_batch_update')!.click();
    });
    await flushAsync(2);

    expect(document.body.textContent).toContain('common:Loading');
    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');

    pendingBatchRefresh.resolve(makeAdminInstalled({ a: '2.0.0', b: '2.0.0' }));
    await flushAsync();

    expect(document.body.textContent).not.toContain('common:Loading');
    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');

    // 3. Plain 500 on team mode + successful stale readback -> toolkit_batch_status_unknown, NEVER refresh-failed.
    await act(async () => {
      root.unmount();
    });
    container.innerHTML = '';
    root = createRoot(container);
    mocks.installTeamPluginWithUrl.mockRejectedValueOnce({
      code: 500,
      message: 'Internal Server Error'
    });
    mocks.getTeamSystemPluginList
      .mockResolvedValueOnce(makeTeamInstalled())
      .mockResolvedValueOnce(makeTeamInstalled({ a: '1.0.0', b: '1.0.0' }));

    await mountPage('team');
    await act(async () => {
      findVisibleBatchToggleButton()!.click();
    });
    await act(async () => {
      findCheckboxByAriaLabel('Tool A')!.click();
    });
    await act(async () => {
      findButtonByText('app:toolkit_batch_update')!.click();
    });
    await flushAsync();

    expect(document.body.textContent).toContain('app:toolkit_batch_status_unknown');
    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');
  });

  it('keeps externalDataset cache and written-unverified guard when tool list succeeds and externalDataset list fails', async () => {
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
          description: { en: 'External KB' },
          icon: '',
          downloadCount: 1,
          downloadUrl: 'https://mp.example.com/dify-kb.pkg'
        }
      ]
    });
    mocks.getMarketplaceToolVersions.mockResolvedValue([
      { toolId: 'dify-kb', version: '2.0.0', etag: 'etag-dify-2', type: 'externalDataset' }
    ]);
    mocks.getAdminExternalDatasetPluginList
      .mockResolvedValueOnce([
        {
          pluginId: 'dify-kb',
          name: { en: 'Dify KB' },
          description: { en: 'External KB' },
          avatar: '',
          version: '1.0.0',
          etag: 'etag-dify-1',
          installationStatus: 'installed',
          referencedDatasetCount: 2
        }
      ])
      .mockRejectedValueOnce(new Error('externalDataset list failed'))
      .mockResolvedValueOnce([
        {
          pluginId: 'dify-kb',
          name: { en: 'Dify KB' },
          description: { en: 'External KB' },
          avatar: '',
          version: '2.0.0',
          etag: 'etag-dify-2',
          installationStatus: 'installed',
          referencedDatasetCount: 2
        }
      ]);
    mocks.intallPluginWithUrl.mockResolvedValueOnce({
      installed: [{ pluginId: 'dify-kb', version: '2.0.0', etag: 'etag-dify-2' }],
      failed: []
    });

    await mountPage('admin');

    // External dataset tab shows updatable button and selectable card.
    expect(findButtonByText('marketplace:toolkit_updatable (1)')).toBeTruthy();
    await act(async () => {
      findVisibleBatchToggleButton()!.click();
    });
    expect(findCheckboxByAriaLabel('Dify KB')?.disabled).toBe(false);

    // Update Dify KB: tool list refresh succeeds, externalDataset list refresh fails.
    await act(async () => {
      findCheckboxByAriaLabel('Dify KB')!.click();
    });
    await act(async () => {
      findButtonByText('app:toolkit_batch_update')!.click();
    });
    await flushAsync();

    // Must keep externalDataset written-unverified guard & refresh-failed banner (NOT cleared by tool list success!).
    expect(document.body.textContent).toContain('app:toolkit_batch_refresh_failed');
    await act(async () => {
      findVisibleBatchToggleButton()!.click();
    });
    expect(findCheckboxByAriaLabel('Dify KB')?.disabled).toBe(true);
    expect(mocks.intallPluginWithUrl).toHaveBeenCalledTimes(1);

    // Manual refresh recovers cleanly and clears updatable indicator.
    await act(async () => {
      findButtonByText('common:refresh')!.click();
    });
    await flushAsync();

    expect(document.body.textContent).not.toContain('app:toolkit_batch_refresh_failed');
    expect(findButtonByText('marketplace:toolkit_updatable')).toBeUndefined();
  });
});
