import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';

const mocks = vi.hoisted(() => ({
  get: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: vi.fn()
}));

import {
  getSystemMigrationList,
  getSystemMigrationPluginAvailability
} from '@/web/common/system/migrations/api';

describe('getSystemMigrationList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes raw cross-version task and stage statuses from JSON responses without failing on ISO timestamps', async () => {
    mocks.get.mockResolvedValue({
      serverTime: '2026-12-10T04:00:00.000Z',
      migrations: [
        {
          id: 'm-future',
          version: '4.19.0',
          order: 1,
          nameKey: 'system_migration:migrations.example.name',
          descriptionKey: 'system_migration:migrations.example.description',
          blockStartup: false,
          independent: false,
          status: 'paused_future',
          failedRecordCount: 0,
          updatedAt: '2026-12-10T03:59:00.000Z',
          progress: [
            {
              key: 'stage-future',
              labelKey: 'system_migration:migrations.example.progress',
              status: 'paused_future',
              updatedAt: '2026-12-10T03:59:00.000Z'
            },
            {
              key: 'stage-ok',
              labelKey: 'system_migration:migrations.example.progress',
              status: SystemMigrationStatusEnum.succeeded
            }
          ]
        }
      ]
    });

    const result = await getSystemMigrationList();

    expect(mocks.get).toHaveBeenCalledWith({ url: '/admin/migrations/list' });
    expect(result.serverTime).toBe('2026-12-10T04:00:00.000Z');
    expect(result.migrations[0].status).toBe(UNKNOWN_ENUM_VALUE);
    expect(result.migrations[0].progress[0].status).toBe(UNKNOWN_ENUM_VALUE);
    expect(result.migrations[0].progress[1].status).toBe(SystemMigrationStatusEnum.succeeded);
  });
});

describe('getSystemMigrationPluginAvailability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes unknown cross-version category statuses to unknown while preserving known statuses', async () => {
    mocks.get.mockResolvedValue({
      serverVersion: '1.3.2',
      marketplaceConnected: true,
      systemTools: {
        total: 3,
        available: 3,
        incompatible: 0,
        updatable: 0,
        status: 'degraded_future'
      },
      teamTools: {
        total: 2,
        available: 1,
        incompatible: 1,
        updatable: 0,
        status: 'partial'
      },
      moderation: {
        total: 1,
        available: 1,
        incompatible: 0,
        updatable: 0
      }
    });

    const result = await getSystemMigrationPluginAvailability();

    expect(mocks.get).toHaveBeenCalledWith({ url: '/admin/migrations/pluginAvailability' });
    expect(result.systemTools.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(result.teamTools.status).toBe('partial');
    expect(result.moderation.status).toBeUndefined();
  });

  it('rejects malformed non-object payloads at the read boundary', async () => {
    mocks.get.mockResolvedValueOnce({
      marketplaceConnected: true,
      systemTools: null,
      teamTools: { total: 0, available: 0, incompatible: 0, updatable: 0 },
      moderation: { total: 0, available: 0, incompatible: 0, updatable: 0 }
    });

    await expect(getSystemMigrationPluginAvailability()).rejects.toThrow(TypeError);
  });
});
