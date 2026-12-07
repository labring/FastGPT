import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemInstanceConfigRawDocDTO } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import { SYSTEM_INSTANCE_CONFIG_DOMAINS } from '@fastgpt/global/common/system/config/schema';

const mocks = vi.hoisted(() => ({
  listRawDocuments: vi.fn<() => Promise<SystemInstanceConfigRawDocDTO[]>>(),
  fastgptFindOneLean: vi.fn<() => Promise<unknown>>(),
  proFindOneLean: vi.fn<() => Promise<unknown>>(),
  hasLegacyMongoSource: vi.fn<() => boolean>()
}));

vi.mock('@fastgpt/service/common/db/dialect', () => ({
  hasLegacyMongoSource: mocks.hasLegacyMongoSource
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual, {
    isolated: true,
    mockHandlers: {
      listRawDocuments: async () => mocks.listRawDocuments()
    }
  });
});

vi.mock('@fastgpt/service/common/system/config/schema', () => ({
  MongoSystemConfigs: {
    findOne: vi.fn((filter: { type?: string }) => ({
      sort: vi.fn(() => ({
        lean: filter?.type === 'fastgptPro' ? mocks.proFindOneLean : mocks.fastgptFindOneLean
      }))
    }))
  }
}));

import { inspectInstanceConfigMigration } from '@/migration/tasks/4180/20261116_migrate_system_configs/service';

describe('inspectInstanceConfigMigration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasLegacyMongoSource.mockReturnValue(true);
    mocks.fastgptFindOneLean.mockResolvedValue({
      value: { feConfigs: {}, systemEnv: {} }
    });
    mocks.proFindOneLean.mockResolvedValue(null);
  });

  it('counts a default-only domain as missing so the entry creates all 11 domains', async () => {
    // feature 没有任何 legacy overrides，但 applyInstanceConfigMigration 仍必须写入空默认域。
    // 完成条件若只统计"有非默认 overrides 的域"，这里会被误判为已完成并直接 skipped。
    mocks.listRawDocuments.mockResolvedValue(
      SYSTEM_INSTANCE_CONFIG_DOMAINS.filter((domain) => domain !== 'feature').map((domain) => ({
        _id: `${domain}-id`,
        domain,
        schemaVersion: 1,
        revision: 1,
        overrides: {},
        explicitDefaultPaths: []
      }))
    );

    const result = await inspectInstanceConfigMigration();

    expect(result.existingDomainCount).toBe(10);
    expect(result.missingDomainCount).toBe(1);
  });

  it('counts domains with legacy non-array explicitDefaultPaths as existing', async () => {
    mocks.listRawDocuments.mockResolvedValue(
      SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => ({
        _id: `${domain}-id`,
        domain,
        schemaVersion: 1,
        revision: 1,
        overrides: {},
        explicitDefaultPaths: domain === 'site' ? 'legacy-string-meta' : []
      }))
    );

    const result = await inspectInstanceConfigMigration();

    expect(result.existingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
    expect(result.missingDomainCount).toBe(0);
  });

  it('skips legacy MongoSystemConfigs queries only when no legacy Mongo source exists', async () => {
    mocks.hasLegacyMongoSource.mockReturnValue(false);
    mocks.listRawDocuments.mockResolvedValue([]);

    const result = await inspectInstanceConfigMigration();

    expect(mocks.fastgptFindOneLean).not.toHaveBeenCalled();
    expect(mocks.proFindOneLean).not.toHaveBeenCalled();
    expect(result.existingDomainCount).toBe(0);
    expect(result.missingDomainCount).toBe(SYSTEM_INSTANCE_CONFIG_DOMAINS.length);
  });
});
