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

import { getSystemMigrationList } from '@/web/common/system/migrations/api';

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
