import { describe, expect, it } from 'vitest';
import { createInstance } from 'i18next';
import zhMigration from '@fastgpt/web/i18n/zh-CN/system_migration.json';
import enMigration from '@fastgpt/web/i18n/en/system_migration.json';
import zhHantMigration from '@fastgpt/web/i18n/zh-Hant/system_migration.json';
import koMigration from '@fastgpt/web/i18n/ko-KR/system_migration.json';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationListItem } from '@fastgpt/global/migration/schema';
import {
  getSystemMigrationDisplayStatus,
  getSystemMigrationErrorText,
  getSystemMigrationProgressPercent,
  normalizeSystemMigrationListResponse,
  normalizeSystemMigrationStatus,
  sortSystemMigrationsForDisplay
} from '@/web/common/system/migrations/utils';

describe('getSystemMigrationErrorText', () => {
  const resources = {
    'zh-CN': { system_migration: zhMigration },
    en: { system_migration: enMigration },
    'zh-Hant': { system_migration: zhHantMigration },
    'ko-KR': { system_migration: koMigration }
  };
  const error = {
    code: 409,
    message: 'system_migration:prerequisite_not_succeeded',
    data: {
      prerequisiteNameKey:
        'system_migration:migrations.20261022_initialize_dataset_vector_indexes.name'
    }
  };

  it.each([
    ['zh-CN', '请先执行「初始化知识库向量索引」，并等待其成功完成后再执行当前任务。'],
    [
      'en',
      'Run "Initialize dataset vector indexes" first and wait for it to succeed before running this task.'
    ],
    ['zh-Hant', '請先執行「初始化知識庫向量索引」，並等待其成功完成後再執行目前任務。'],
    [
      'ko-KR',
      '먼저 "데이터셋 벡터 인덱스 초기화" 작업을 실행하고 성공적으로 완료된 후 현재 작업을 실행하세요.'
    ]
  ])('translates both the task name and instruction in %s', async (language, expected) => {
    const i18n = createInstance();
    await i18n.init({ lng: language, resources, fallbackLng: false });
    const t = i18n.t.bind(i18n) as (key: string, options?: { name: string }) => string;

    expect(getSystemMigrationErrorText(error, t)).toBe(expected);
    expect(getSystemMigrationErrorText(error, t)).not.toContain('20261022');
    expect(getSystemMigrationErrorText(new Error('Network failure'), t)).toBe('Network failure');
  });
});

const createMigration = (
  input: Partial<SystemMigrationListItem> = {}
): SystemMigrationListItem => ({
  id: '20260903_ui_state',
  version: '4.17.0',
  order: 1,
  nameKey: 'system_migration:migrations.example.name',
  descriptionKey: 'system_migration:migrations.example.description',
  blockStartup: false,
  independent: true,
  status: SystemMigrationStatusEnum.pending,
  progress: [],
  failedRecordCount: 0,
  ...input
});

describe('system migration UI state', () => {
  it('marks an expired running lease as waiting for takeover', () => {
    const migration = createMigration({
      status: SystemMigrationStatusEnum.running,
      leaseExpireAt: new Date('2026-09-03T10:00:00.000Z')
    });

    expect(
      getSystemMigrationDisplayStatus({
        migration,
        serverTime: '2026-09-03T10:00:01.000Z'
      })
    ).toBe('reclaiming');
    expect(
      getSystemMigrationDisplayStatus({
        migration,
        serverTime: '2026-09-03T09:59:59.000Z'
      })
    ).toBe(SystemMigrationStatusEnum.running);
    expect(
      getSystemMigrationDisplayStatus({
        migration: { ...migration, leaseExpireAt: undefined },
        serverTime: '2026-09-03T10:00:01.000Z'
      })
    ).toBe('reclaiming');
  });

  it('bounds deterministic progress and omits an unknown total', () => {
    expect(
      getSystemMigrationProgressPercent({
        key: 'test_progress',
        labelKey: 'system_migration:migrations.example.progress',
        status: SystemMigrationStatusEnum.running,
        current: 12,
        total: 10,
        updatedAt: new Date()
      })
    ).toBe(100);
    expect(
      getSystemMigrationProgressPercent({
        key: 'test_progress',
        labelKey: 'system_migration:migrations.example.progress',
        status: SystemMigrationStatusEnum.running,
        current: 12,
        updatedAt: new Date()
      })
    ).toBeUndefined();
  });

  it('shows explicitly empty progress and uses provided counts for nonempty totals', () => {
    const progress = {
      key: 'test_progress',
      labelKey: 'system_migration:migrations.example.progress',
      status: SystemMigrationStatusEnum.running,
      current: 0,
      total: 0
    };
    expect(getSystemMigrationProgressPercent(progress)).toBe(0);
    expect(
      getSystemMigrationProgressPercent({
        ...progress,
        status: SystemMigrationStatusEnum.succeeded
      })
    ).toBe(100);
    expect(
      getSystemMigrationProgressPercent({
        ...progress,
        total: 10
      })
    ).toBe(0);
    expect(
      getSystemMigrationProgressPercent({
        ...progress,
        status: SystemMigrationStatusEnum.succeeded,
        current: 3,
        total: 10
      })
    ).toBe(30);
  });

  it.each(Object.values(SystemMigrationStatusEnum))(
    'hides absent or incomplete progress regardless of stage status %s',
    (status) => {
      const progress = {
        key: 'test_progress',
        labelKey: 'system_migration:migrations.example.progress',
        status
      };
      expect(getSystemMigrationProgressPercent(progress)).toBeUndefined();
      expect(getSystemMigrationProgressPercent({ ...progress, current: 0 })).toBeUndefined();
      expect(getSystemMigrationProgressPercent({ ...progress, total: 0 })).toBeUndefined();
    }
  );

  it('sorts migrations by status priority while preserving default order within the same status', () => {
    const serverTime = new Date('2026-12-04T05:00:00.000Z');
    const validLease = new Date('2026-12-04T05:05:00.000Z');
    const expiredLease = new Date('2026-12-04T04:55:00.000Z');

    const input = [
      createMigration({ id: 'succeeded-1', order: 1, status: SystemMigrationStatusEnum.succeeded }),
      createMigration({ id: 'pending-1', order: 2, status: SystemMigrationStatusEnum.pending }),
      createMigration({
        id: 'running-1',
        order: 3,
        status: SystemMigrationStatusEnum.running,
        leaseExpireAt: validLease
      }),
      createMigration({ id: 'waiting-1', order: 4, status: SystemMigrationStatusEnum.waiting }),
      createMigration({ id: 'succeeded-2', order: 5, status: SystemMigrationStatusEnum.succeeded }),
      createMigration({
        id: 'reclaiming-1',
        order: 6,
        status: SystemMigrationStatusEnum.running,
        leaseExpireAt: expiredLease
      }),
      createMigration({ id: 'failed-1', order: 7, status: SystemMigrationStatusEnum.failed }),
      createMigration({ id: 'waiting-2', order: 8, status: SystemMigrationStatusEnum.waiting }),
      createMigration({ id: 'pending-2', order: 9, status: SystemMigrationStatusEnum.pending }),
      createMigration({
        id: 'running-2',
        order: 10,
        status: SystemMigrationStatusEnum.running,
        leaseExpireAt: validLease
      }),
      createMigration({ id: 'failed-2', order: 11, status: SystemMigrationStatusEnum.failed })
    ];
    const originalIds = input.map((item) => item.id);

    const sorted = sortSystemMigrationsForDisplay({ migrations: input, serverTime });

    expect(sorted.map((item) => item.id)).toEqual([
      'failed-1',
      'failed-2',
      'reclaiming-1',
      'waiting-1',
      'waiting-2',
      'running-1',
      'running-2',
      'pending-1',
      'pending-2',
      'succeeded-1',
      'succeeded-2'
    ]);
    // 不修改入参数组
    expect(input.map((item) => item.id)).toEqual(originalIds);

    const unknownMigration = createMigration({ id: 'unknown-1', status: UNKNOWN_ENUM_VALUE });
    const rawUnknownMigration: SystemMigrationListItem = JSON.parse(
      JSON.stringify({
        ...createMigration({ id: 'raw-future-1' }),
        status: 'paused_future',
        progress: [
          {
            key: 'stage-future',
            labelKey: 'system_migration:migrations.example.progress',
            status: 'paused_future',
            current: 0,
            total: 0
          }
        ]
      })
    );
    expect(normalizeSystemMigrationStatus('paused_future')).toBe(UNKNOWN_ENUM_VALUE);
    expect(getSystemMigrationDisplayStatus({ migration: unknownMigration, serverTime })).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(getSystemMigrationDisplayStatus({ migration: rawUnknownMigration, serverTime })).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect(getSystemMigrationProgressPercent(rawUnknownMigration.progress[0])).toBe(0);
    expect(
      sortSystemMigrationsForDisplay({
        migrations: [
          rawUnknownMigration,
          unknownMigration,
          createMigration({ id: 'ok-1', status: SystemMigrationStatusEnum.succeeded })
        ],
        serverTime
      }).map((item) => item.id)
    ).toEqual(['ok-1', 'raw-future-1', 'unknown-1']);

    const normalized = normalizeSystemMigrationListResponse({
      serverTime,
      migrations: [rawUnknownMigration]
    });
    expect(normalized.migrations[0].status).toBe(UNKNOWN_ENUM_VALUE);
    expect(normalized.migrations[0].progress[0].status).toBe(UNKNOWN_ENUM_VALUE);
  });
});
