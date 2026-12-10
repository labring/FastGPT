import React from 'react';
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
  SystemMigrationProgressListItem
} from '@fastgpt/global/migration/schema';

const mocks = vi.hoisted(() => ({
  data: undefined as SystemMigrationListResponse | undefined,
  get: vi.fn(),
  queryFn: undefined as (() => Promise<SystemMigrationListResponse>) | undefined
}));
const i18n = createInstance();

vi.mock('@tanstack/react-query', () => ({
  useQuery: (queryKey: unknown, queryFn?: () => Promise<SystemMigrationListResponse>) => {
    if (Array.isArray(queryKey) && queryKey[0] === 'systemMigrationList' && queryFn) {
      mocks.queryFn = queryFn;
    }
    return { data: mocks.data, isFetching: false, isError: false, refetch: vi.fn() };
  }
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: i18n.t.bind(i18n) })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ runAsync: vi.fn(), loading: false })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Textarea/JsonEditor', () => ({ default: () => null }));
vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: vi.fn()
}));

import SystemMigrationsPage from '@/pageComponents/admin/config/Migration';

beforeAll(async () => {
  vi.stubGlobal('React', React);
  await i18n.init({
    lng: 'zh-CN',
    resources: {
      'zh-CN': {
        common: zhCommon,
        system_migration: {
          ...zhMigration,
          'migrations.test_chat_source.name': '回填对话调用来源',
          'migrations.test_chat_source.description': '回填历史调用来源',
          'migrations.test_chat_source.chats': '对话来源',
          'migrations.test_system_configs.name': '系统配置迁移',
          'migrations.test_system_configs.description': '统一迁移旧系统配置与环境变量',
          'migrations.test_system_configs.result':
            '已迁移 {{migratedDomainCount}} 个配置域，清理 {{removedFieldCount}} 个废弃字段；{{skippedConfigCount}} 个旧配置项被跳过或需人工处理。',
          'migrations.test_openapi_type.name': '回填 API Key 类型',
          'migrations.test_openapi_type.description': '回填 API Key 类型',
          'migrations.test_sql_fulltext.name': '迁移向量库全文检索',
          'migrations.test_sql_fulltext.description': '迁移向量库全文检索',
          'migrations.test_vector_indexes.name': '初始化知识库向量索引',
          'migrations.test_vector_indexes.description': '初始化知识库向量索引'
        }
      }
    }
  });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.data = undefined;
  mocks.queryFn = undefined;
});
afterAll(() => vi.unstubAllGlobals());

/** 真实渲染升级页面，只替换摘要接口与无关弹窗，验证计数和进度条的最终 DOM。 */
const renderProgress = (progress: Omit<SystemMigrationProgressListItem, 'key' | 'labelKey'>[]) => {
  mocks.data = {
    serverTime: new Date(),
    migrations: [
      {
        id: '20261104_backfill_chat_publish_source',
        version: '4.18.0',
        order: 1,
        nameKey: 'system_migration:migrations.20261104_backfill_chat_publish_source.name',
        descriptionKey:
          'system_migration:migrations.20261104_backfill_chat_publish_source.description',
        blockStartup: false,
        independent: true,
        status: SystemMigrationStatusEnum.running,
        failedRecordCount: 0,
        progress: progress.map((item, index) => ({
          ...item,
          key: `stage-${index}`,
          labelKey: 'system_migration:migrations.test_chat_source.chats'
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
        id: 'test_system_configs',
        version: '4.18.0',
        order: 1,
        nameKey: 'system_migration:migrations.test_system_configs.name',
        descriptionKey: 'system_migration:migrations.test_system_configs.description',
        blockStartup: true,
        independent: false,
        status: SystemMigrationStatusEnum.succeeded,
        failedRecordCount: 0,
        result: {
          key: 'system_migration:migrations.test_system_configs.result',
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
          version: '4.18.0',
          order: 1,
          nameKey: 'system_migration:migrations.test_system_configs.name',
          descriptionKey: 'system_migration:migrations.test_system_configs.description',
          blockStartup: true,
          independent: false,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-pending',
          version: '4.18.0',
          order: 2,
          nameKey: 'system_migration:migrations.test_openapi_type.name',
          descriptionKey: 'system_migration:migrations.test_openapi_type.description',
          blockStartup: false,
          independent: true,
          status: SystemMigrationStatusEnum.pending,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-running',
          version: '4.18.0',
          order: 3,
          nameKey: 'system_migration:migrations.test_chat_source.name',
          descriptionKey: 'system_migration:migrations.test_chat_source.description',
          blockStartup: false,
          independent: true,
          status: SystemMigrationStatusEnum.running,
          leaseExpireAt: validLease,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-waiting',
          version: '4.18.0',
          order: 4,
          nameKey: 'system_migration:migrations.test_sql_fulltext.name',
          descriptionKey: 'system_migration:migrations.test_sql_fulltext.description',
          blockStartup: false,
          independent: false,
          status: SystemMigrationStatusEnum.waiting,
          failedRecordCount: 0,
          progress: []
        },
        {
          id: 'm-failed',
          version: '4.18.0',
          order: 5,
          nameKey: 'system_migration:migrations.test_vector_indexes.name',
          descriptionKey: 'system_migration:migrations.test_vector_indexes.description',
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
        '初始化知识库向量索引',
        '迁移向量库全文检索',
        '回填对话调用来源',
        '回填 API Key 类型',
        '系统配置迁移'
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
            nameKey: 'system_migration:migrations.test_sql_fulltext.name',
            descriptionKey: 'system_migration:migrations.test_sql_fulltext.description',
            blockStartup: false,
            independent: false,
            status: 'paused_future',
            failedRecordCount: 0,
            progress: [
              {
                key: 'stage-task-future',
                labelKey: 'system_migration:migrations.test_chat_source.chats',
                status: SystemMigrationStatusEnum.pending
              }
            ]
          },
          {
            id: 'm-raw-future-stage',
            version: '4.19.0',
            order: 2,
            nameKey: 'system_migration:migrations.test_chat_source.name',
            descriptionKey: 'system_migration:migrations.test_chat_source.description',
            blockStartup: false,
            independent: true,
            status: SystemMigrationStatusEnum.running,
            leaseExpireAt: new Date('2026-12-10T04:05:00.000Z'),
            failedRecordCount: 0,
            progress: [
              {
                key: 'stage-future',
                labelKey: 'system_migration:migrations.test_chat_source.chats',
                status: 'paused_future',
                current: 2,
                total: 10
              }
            ]
          },
          {
            id: 'm-succeeded',
            version: '4.18.0',
            order: 3,
            nameKey: 'system_migration:migrations.test_system_configs.name',
            descriptionKey: 'system_migration:migrations.test_system_configs.description',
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
      expect(text.indexOf('系统配置迁移')).toBeLessThan(text.indexOf('迁移向量库全文检索'));
    } finally {
      dom.window.close();
    }
  });
});
