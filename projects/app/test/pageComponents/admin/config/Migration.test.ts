import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { DATASET_STORAGE_MIGRATION_ID } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/constants';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { createInstance } from 'i18next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '@fastgpt/web/styles/theme';
import zhCommon from '@fastgpt/web/i18n/zh-CN/common.json';
import zhMigration from '@fastgpt/web/i18n/zh-CN/system_migration.json';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationListResponse,
  SystemMigrationPluginAvailabilityResponse,
  SystemMigrationProgressListItem
} from '@fastgpt/global/migration/schema';

const mocks = vi.hoisted(() => ({
  data: undefined as SystemMigrationListResponse | undefined,
  availability: undefined as SystemMigrationPluginAvailabilityResponse | undefined,
  availabilityLoading: false,
  availabilityError: false,
  availabilityRefetch: vi.fn(),
  routerPush: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  confirm: vi.fn(),
  queryFn: undefined as (() => Promise<SystemMigrationListResponse>) | undefined
}));
const i18n = createInstance();

vi.mock('next/router', () => ({
  useRouter: () => ({
    push: mocks.routerPush
  })
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (queryKey: unknown, queryFn?: () => Promise<unknown>) => {
    const key = Array.isArray(queryKey) ? queryKey[0] : undefined;
    if (key === 'systemMigrationPluginAvailability') {
      return {
        data: mocks.availability,
        isLoading: mocks.availabilityLoading,
        isFetching: false,
        isError: mocks.availabilityError,
        refetch: mocks.availabilityRefetch
      };
    }
    if (key === 'systemMigrationList' && queryFn) {
      mocks.queryFn = queryFn as () => Promise<SystemMigrationListResponse>;
    }
    return { data: mocks.data, isFetching: false, isError: false, refetch: vi.fn() };
  }
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: i18n.t.bind(i18n) })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (runAsync: unknown) => ({ runAsync, loading: false })
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    openConfirm: (options: unknown) => () => mocks.confirm(options),
    ConfirmModal: () => null
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({ default: () => null }));
vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post
}));

import SystemMigrationsPage from '@/pageComponents/admin/config/Migration';

const testMigrationsI18n = {
  'migrations.20260903_sample_backfill.name': '回填示例数据',
  'migrations.20260903_sample_backfill.description': '回填示例数据描述',
  'migrations.20260903_sample_backfill.items': '示例集合',
  'migrations.20260903_sample_config.name': '初始化示例配置',
  'migrations.20260903_sample_config.description': '初始化示例配置描述',
  'migrations.20260903_sample_config.result':
    '已完成 {{migratedDomainCount}} 个域、清理 {{removedFieldCount}} 个字段，跳过 {{skippedConfigCount}} 个旧配置项（涉及 {{skippedDomainCount}} 个域：{{skippedPaths}}）。',
  'migrations.20260903_sample_key.name': '回填示例密钥类型',
  'migrations.20260903_sample_key.description': '回填示例密钥类型描述',
  'migrations.20260903_sample_manual.name': '手动执行示例迁移',
  'migrations.20260903_sample_manual.description': '手动执行示例迁移描述',
  'migrations.20260903_sample_index.name': '初始化示例索引',
  'migrations.20260903_sample_index.description': '初始化示例索引描述'
};

beforeAll(async () => {
  vi.stubGlobal('React', React);
  await i18n.init({
    lng: 'zh-CN',
    resources: {
      'zh-CN': {
        common: zhCommon,
        system_migration: { ...zhMigration, ...testMigrationsI18n }
      }
    }
  });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.data = undefined;
  mocks.availability = undefined;
  mocks.availabilityLoading = false;
  mocks.availabilityError = false;
  mocks.queryFn = undefined;
});
afterAll(() => vi.unstubAllGlobals());

/** 真实渲染升级页面，只替换摘要接口与无关弹窗，验证计数和进度条的最终 DOM。 */
const renderProgress = (progress: Omit<SystemMigrationProgressListItem, 'key' | 'labelKey'>[]) => {
  mocks.data = {
    serverTime: new Date(),
    migrations: [
      {
        id: '20260903_sample_backfill',
        version: '4.19.0',
        order: 1,
        nameKey: 'system_migration:migrations.20260903_sample_backfill.name',
        descriptionKey: 'system_migration:migrations.20260903_sample_backfill.description',
        blockStartup: false,
        independent: true,
        status: SystemMigrationStatusEnum.running,
        failedRecordCount: 0,
        progress: progress.map((item, index) => ({
          ...item,
          key: `stage-${index}`,
          labelKey: 'system_migration:migrations.20260903_sample_backfill.items'
        }))
      }
    ]
  };
  return new JSDOM(
    renderToStaticMarkup(
      React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
    )
  );
};

const renderSucceededResult = (params: Record<string, string | number>) => {
  mocks.data = {
    serverTime: new Date(),
    migrations: [
      {
        id: '20260903_sample_config',
        version: '4.19.0',
        order: 1,
        nameKey: 'system_migration:migrations.20260903_sample_config.name',
        descriptionKey: 'system_migration:migrations.20260903_sample_config.description',
        blockStartup: true,
        independent: false,
        status: SystemMigrationStatusEnum.succeeded,
        failedRecordCount: 0,
        result: {
          key: 'system_migration:migrations.20260903_sample_config.result',
          params
        },
        progress: []
      }
    ]
  } as SystemMigrationListResponse;
  return new JSDOM(
    renderToStaticMarkup(
      React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
    )
  );
};

describe('migration stage progress', () => {
  it('shows processed counts without a total while running, completed or failed, including zero', () => {
    const dom = renderProgress([
      { status: SystemMigrationStatusEnum.running, current: 0 },
      { status: SystemMigrationStatusEnum.succeeded, current: 2776 },
      { status: SystemMigrationStatusEnum.failed, current: 15826 }
    ]);
    try {
      const document = dom.window.document;
      for (const count of [0, 2776, 15826]) {
        expect(document.body.textContent).toContain(`已处理 ${count} 条`);
      }
      expect(document.querySelector('[role="progressbar"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('keeps the current/total label and determinate progress when a total is known', () => {
    const dom = renderProgress([
      { status: SystemMigrationStatusEnum.running, current: 4, total: 10 }
    ]);
    try {
      expect(dom.window.document.body.textContent).toContain('4 / 10');
      expect(
        dom.window.document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')
      ).toBe('40');
    } finally {
      dom.window.close();
    }
  });

  it('shows skipped legacy config paths in a succeeded result', () => {
    const dom = renderSucceededResult({
      migratedDomainCount: 11,
      removedFieldCount: 0,
      skippedConfigCount: 2,
      skippedDomainCount: 1,
      skippedPaths: 'security.maxLoginSession, commercial.*'
    });
    try {
      const text = dom.window.document.body.textContent ?? '';
      expect(text).toContain('2 个旧配置项');
      expect(text).toContain('security.maxLoginSession');
      expect(text).toContain('commercial.*');
    } finally {
      dom.window.close();
    }
  });

  it('does not invent a processed count or percentage for stages that have not reported one', () => {
    const dom = renderProgress([
      { status: SystemMigrationStatusEnum.pending },
      { status: SystemMigrationStatusEnum.running, total: 10 },
      { status: SystemMigrationStatusEnum.succeeded }
    ]);
    try {
      expect(dom.window.document.body.textContent).not.toContain('已处理');
      expect(dom.window.document.querySelector('[role="progressbar"]')).toBeNull();
    } finally {
      dom.window.close();
    }
  });

  it('renders migration cards in priority order: failed, waiting, running, pending, succeeded', () => {
    const serverTime = new Date('2026-12-04T05:00:00.000Z');
    const validLease = new Date('2026-12-04T05:05:00.000Z');
    mocks.data = {
      serverTime,
      migrations: [
        {
          id: 'm-succeeded',
          version: '4.19.0',
          order: 1,
          nameKey: 'system_migration:migrations.20260903_sample_config.name',
          descriptionKey: 'system_migration:migrations.20260903_sample_config.description',
          blockStartup: true,
          independent: false,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-pending',
          version: '4.19.0',
          order: 2,
          nameKey: 'system_migration:migrations.20260903_sample_key.name',
          descriptionKey: 'system_migration:migrations.20260903_sample_key.description',
          blockStartup: false,
          independent: true,
          status: SystemMigrationStatusEnum.pending,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-running',
          version: '4.19.0',
          order: 3,
          nameKey: 'system_migration:migrations.20260903_sample_backfill.name',
          descriptionKey: 'system_migration:migrations.20260903_sample_backfill.description',
          blockStartup: false,
          independent: true,
          status: SystemMigrationStatusEnum.running,
          leaseExpireAt: validLease,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-waiting',
          version: '4.19.0',
          order: 4,
          nameKey: 'system_migration:migrations.20260903_sample_manual.name',
          descriptionKey: 'system_migration:migrations.20260903_sample_manual.description',
          blockStartup: false,
          independent: false,
          status: SystemMigrationStatusEnum.waiting,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-failed',
          version: '4.19.0',
          order: 5,
          nameKey: 'system_migration:migrations.20260903_sample_index.name',
          descriptionKey: 'system_migration:migrations.20260903_sample_index.description',
          blockStartup: false,
          independent: false,
          status: SystemMigrationStatusEnum.failed,
          failedRecordCount: 0,
          progress: []
        }
      ]
    };

    const dom = new JSDOM(
      renderToStaticMarkup(
        React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
      )
    );
    try {
      const text = dom.window.document.body.textContent ?? '';
      const orderedNames = [
        testMigrationsI18n['migrations.20260903_sample_index.name'],
        testMigrationsI18n['migrations.20260903_sample_manual.name'],
        testMigrationsI18n['migrations.20260903_sample_backfill.name'],
        testMigrationsI18n['migrations.20260903_sample_key.name'],
        testMigrationsI18n['migrations.20260903_sample_config.name']
      ];
      const positions = orderedNames.map((name) => text.indexOf(name));
      expect(positions.every((pos) => pos >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    } finally {
      dom.window.close();
    }
  });

  it('renders raw cross-version task and stage statuses from the real list query boundary as unknown badges without crashing or exposing write actions', async () => {
    const serverTime = new Date('2026-12-10T04:00:00.000Z');
    // 模拟旧版管理页经真实 HTTP 列表读取边界收到新版后端 JSON 响应（含未识别任务态、阶段态及 ISO 时间字符串）。
    const rawPayload = JSON.parse(
      JSON.stringify({
        serverTime,
        migrations: [
          {
            id: 'm-raw-future-task',
            version: '4.19.0',
            order: 1,
            nameKey: 'system_migration:migrations.20260903_sample_manual.name',
            descriptionKey: 'system_migration:migrations.20260903_sample_manual.description',
            blockStartup: false,
            independent: false,
            status: 'paused_future',
            failedRecordCount: 0,
            progress: [
              {
                key: 'stage-task-future',
                labelKey: 'system_migration:migrations.20260903_sample_backfill.items',
                status: SystemMigrationStatusEnum.pending
              }
            ]
          },
          {
            id: 'm-raw-future-stage',
            version: '4.19.0',
            order: 2,
            nameKey: 'system_migration:migrations.20260903_sample_backfill.name',
            descriptionKey: 'system_migration:migrations.20260903_sample_backfill.description',
            blockStartup: false,
            independent: true,
            status: SystemMigrationStatusEnum.running,
            leaseExpireAt: new Date('2026-12-10T04:05:00.000Z'),
            failedRecordCount: 0,
            progress: [
              {
                key: 'stage-future',
                labelKey: 'system_migration:migrations.20260903_sample_backfill.items',
                status: 'paused_future',
                current: 2,
                total: 10
              }
            ]
          },
          {
            id: 'm-succeeded',
            version: '4.19.0',
            order: 3,
            nameKey: 'system_migration:migrations.20260903_sample_config.name',
            descriptionKey: 'system_migration:migrations.20260903_sample_config.description',
            blockStartup: true,
            independent: false,
            status: SystemMigrationStatusEnum.succeeded,
            failedRecordCount: 0,
            progress: []
          }
        ]
      })
    );
    mocks.get.mockResolvedValueOnce(rawPayload);

    // 捕获页面实际传给 useQuery 的列表读取函数，再将真实边界归一化后的结果交回页面渲染。
    renderToStaticMarkup(
      React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
    );
    expect(mocks.queryFn).toBeDefined();
    mocks.data = await mocks.queryFn!();
    expect(mocks.get).toHaveBeenCalledWith({ url: '/admin/migrations/list' });

    let markup = '';
    expect(() => {
      markup = renderToStaticMarkup(
        React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
      );
    }).not.toThrow();

    const dom = new JSDOM(markup);
    try {
      const text = dom.window.document.body.textContent ?? '';
      // 任务未知态与阶段未知态各自渲染一枚中性「未知」徽标，且未知任务排在已完成任务之后、不展示启动/重试按钮。
      expect(text.match(new RegExp(zhCommon.UnKnow, 'g'))).toHaveLength(2);
      expect(text).not.toContain(zhMigration.start_migration);
      expect(text).not.toContain(zhMigration.retry_migration);
      expect(
        dom.window.document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')
      ).toBe('20');
      expect(
        text.indexOf(testMigrationsI18n['migrations.20260903_sample_config.name'])
      ).toBeLessThan(text.indexOf(testMigrationsI18n['migrations.20260903_sample_manual.name']));
    } finally {
      dom.window.close();
    }
  });

  it('renders chat interactive checkpoints migration result summary with scalar counts', () => {
    mocks.data = {
      serverTime: new Date('2026-12-10T05:00:00.000Z'),
      migrations: [
        {
          id: '20261210_migrate_chat_interactive_checkpoints',
          version: '4.19.0',
          order: 15,
          nameKey: 'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.name',
          descriptionKey:
            'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.description',
          blockStartup: false,
          independent: false,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0,
          result: {
            key: 'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.result',
            params: {
              scannedItems: 120,
              shrunkItems: 42,
              prunedMemoryItems: 15
            }
          },
          progress: []
        }
      ]
    };

    const dom = new JSDOM(
      renderToStaticMarkup(
        React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
      )
    );
    try {
      const text = dom.window.document.body.textContent ?? '';
      expect(text).toContain(
        zhMigration['migrations.20261210_migrate_chat_interactive_checkpoints.name']
      );
      expect(text).toContain('已扫描 120 条消息');
      expect(text).toContain('瘦身交互卡片消息 42 条');
      expect(text).toContain('清理旧断点记忆 15 条');
    } finally {
      dom.window.close();
    }
  });
});

describe('storage reconciliation confirmation', () => {
  it.each([
    [SystemMigrationStatusEnum.waiting, zhMigration.start_migration, 'start'],
    [SystemMigrationStatusEnum.failed, zhMigration.retry_migration, 'retry']
  ] as const)('waits for confirmation before the %s action', async (status, label, action) => {
    const id = DATASET_STORAGE_MIGRATION_ID;
    mocks.data = {
      serverTime: new Date(),
      migrations: [
        {
          id,
          status,
          order: 1,
          version: '4.19.0',
          nameKey: `system_migration:migrations.${id}.name`,
          descriptionKey: `system_migration:migrations.${id}.description`,
          blockStartup: false,
          independent: false,
          failedRecordCount: 0,
          progress: []
        }
      ]
    } as SystemMigrationListResponse;
    const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost'
    });
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('React', React);
    const root = createRoot(dom.window.document.querySelector('main')!);
    try {
      flushSync(() =>
        root.render(
          React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
        )
      );
      const button = Array.from(dom.window.document.querySelectorAll('button')).find(
        (item) => item.textContent === label
      );
      button!.click();
      expect(mocks.post).not.toHaveBeenCalled();
      expect(mocks.confirm).toHaveBeenCalledOnce();
      const options = mocks.confirm.mock.calls[0][0];
      expect(options.customContent).toContain('直接删除');
      await options.onConfirm();
      expect(mocks.post).toHaveBeenCalledExactlyOnceWith({
        url: '/admin/migrations/' + action,
        data: { migrationId: id }
      });
    } finally {
      root.unmount();
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });
});

describe('plugin availability section', () => {
  const renderInteractive = () => {
    mocks.data = {
      serverTime: new Date(),
      migrations: []
    };
    const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost'
    });
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('React', React);
    const root = createRoot(dom.window.document.querySelector('main')!);
    flushSync(() =>
      root.render(
        React.createElement(ChakraProvider, { theme }, React.createElement(SystemMigrationsPage))
      )
    );
    return {
      dom,
      cleanup: () => {
        root.unmount();
        dom.window.close();
        vi.unstubAllGlobals();
      }
    };
  };

  it('renders online availability summary and routes update buttons to each category marketplace', () => {
    mocks.availability = {
      serverVersion: '1.3.2',
      marketplaceConnected: true,
      systemTools: {
        total: 2,
        available: 1,
        incompatible: 1,
        updatable: 1,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      teamTools: {
        total: 3,
        available: 2,
        incompatible: 1,
        updatable: 1,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      },
      moderation: {
        total: 1,
        available: 0,
        incompatible: 1,
        updatable: 1,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: true
      }
    };

    const { dom, cleanup } = renderInteractive();
    try {
      const text = dom.window.document.body.textContent ?? '';
      expect(text).toContain('fastgpt-plugin v1.3.2');
      expect(text).toContain(zhMigration.plugin_marketplace_online);

      const updateButtons = Array.from(dom.window.document.querySelectorAll('button')).filter(
        (btn) => btn.textContent === zhMigration.plugin_go_update
      );
      expect(updateButtons).toHaveLength(3);
      updateButtons.forEach((btn) => btn.click());
      expect(mocks.routerPush.mock.calls.map((args) => args[0])).toEqual([
        '/config/tool/marketplace',
        '/dashboard/tool/marketplace',
        '/config/tool/marketplace?type=moderation'
      ]);
    } finally {
      cleanup();
    }
  });

  it('renders offline banner and routes to management pages when marketplace is disconnected', () => {
    mocks.availability = {
      serverVersion: '1.3.2',
      marketplaceConnected: false,
      systemTools: {
        total: 1,
        available: 0,
        incompatible: 1,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      },
      teamTools: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      },
      moderation: {
        total: 1,
        available: 0,
        incompatible: 1,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      }
    };

    const { dom, cleanup } = renderInteractive();
    try {
      const text = dom.window.document.body.textContent ?? '';
      expect(text).toContain(zhMigration.plugin_offline_handle_tip);
      const offlineButtons = Array.from(dom.window.document.querySelectorAll('button')).filter(
        (btn) => btn.textContent === zhMigration.plugin_go_handle_offline
      );
      expect(offlineButtons).toHaveLength(3);
      offlineButtons.forEach((btn) => btn.click());
      expect(mocks.routerPush.mock.calls.map((args) => args[0])).toEqual([
        '/admin/resources/tool',
        '/dashboard/systemTool',
        '/admin/moderation/policy'
      ]);
    } finally {
      cleanup();
    }
  });

  it('keeps the availability section visible with retry on endpoint 500 or per-category failure/unknown states', () => {
    mocks.availability = undefined;
    mocks.availabilityError = true;
    const errRender = renderInteractive();
    try {
      const text = errRender.dom.window.document.body.textContent ?? '';
      expect(text).toContain(zhMigration.plugin_availability_title);
      expect(text).toContain(zhMigration.plugin_availability_load_failed);
      const retryBtn = Array.from(errRender.dom.window.document.querySelectorAll('button')).find(
        (btn) => btn.textContent === zhMigration.plugin_retry_check
      );
      expect(retryBtn).toBeTruthy();
      retryBtn!.click();
      expect(mocks.availabilityRefetch).toHaveBeenCalledTimes(1);
    } finally {
      errRender.cleanup();
    }

    mocks.availabilityError = false;
    mocks.availability = {
      serverVersion: '1.3.2',
      marketplaceConnected: false,
      systemTools: {
        total: 0,
        available: 0,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'error',
        marketplaceConnected: true
      },
      teamTools: {
        total: 51,
        available: 50,
        incompatible: 0,
        updatable: 0,
        unknown: 1,
        status: 'partial',
        marketplaceConnected: true
      },
      moderation: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0,
        unknown: 0,
        status: 'ok',
        marketplaceConnected: false
      }
    };
    const partialRender = renderInteractive();
    try {
      const text = partialRender.dom.window.document.body.textContent ?? '';
      expect(text).toContain(zhMigration.plugin_status_unknown);
      expect(text).toContain('1 个状态未知');
      expect(text).toContain(zhMigration.plugin_category_load_failed_tip);
      // 仅 moderation 正常，系统工具失败与团队工具部分未知均不得显示「全部可用」
      expect(text).not.toContain('全部可用（50 / 51）');
      expect(text).not.toContain('全部可用（0 / 0）');
      expect(text).toContain('全部可用（1 / 1）');
    } finally {
      partialRender.cleanup();
    }
  });

  it('replaces stale all-available summary with unknown/retry on refresh failure and recovers on next success', () => {
    const allOkSummary = {
      total: 3,
      available: 3,
      incompatible: 0,
      updatable: 0,
      unknown: 0,
      status: 'ok' as const,
      marketplaceConnected: true
    };
    const degradedSummary = {
      total: 3,
      available: 2,
      incompatible: 1,
      updatable: 1,
      unknown: 0,
      status: 'ok' as const,
      marketplaceConnected: true
    };

    // 1. 首次成功：三类全部可用 3/3
    mocks.availability = {
      serverVersion: '1.3.2',
      marketplaceConnected: true,
      systemTools: allOkSummary,
      teamTools: allOkSummary,
      moderation: allOkSummary
    };
    mocks.availabilityError = false;
    const initialRender = renderInteractive();
    try {
      const text = initialRender.dom.window.document.body.textContent ?? '';
      expect(text).toContain('全部可用（3 / 3）');
      expect(text).not.toContain(zhMigration.plugin_availability_load_failed);
    } finally {
      initialRender.cleanup();
    }

    // 2. 刷新失败（React Query 保留上次缓存 data 且 isError=true）：必须优先展示未知态与重新检查，绝不继续误报全绿 3/3
    mocks.availabilityError = true;
    const staleErrorRender = renderInteractive();
    try {
      const text = staleErrorRender.dom.window.document.body.textContent ?? '';
      expect(text).toContain(zhMigration.plugin_status_unknown);
      expect(text).toContain(zhMigration.plugin_availability_load_failed);
      expect(text).not.toContain('全部可用（3 / 3）');
      const retryBtn = Array.from(
        staleErrorRender.dom.window.document.querySelectorAll('button')
      ).find((btn) => btn.textContent === zhMigration.plugin_retry_check);
      expect(retryBtn).toBeTruthy();
      retryBtn!.click();
      expect(mocks.availabilityRefetch).toHaveBeenCalled();
    } finally {
      staleErrorRender.cleanup();
    }

    // 3. 再次成功：恢复展示最新不可用统计
    mocks.availabilityError = false;
    mocks.availability = {
      serverVersion: '1.3.2',
      marketplaceConnected: true,
      systemTools: degradedSummary,
      teamTools: allOkSummary,
      moderation: allOkSummary
    };
    const recoveredRender = renderInteractive();
    try {
      const text = recoveredRender.dom.window.document.body.textContent ?? '';
      expect(text).toContain('1 个不可用');
      expect(text).not.toContain(zhMigration.plugin_availability_load_failed);
    } finally {
      recoveredRender.cleanup();
    }
  });
});
