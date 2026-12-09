import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SystemInstanceConfigDomainDTO,
  SystemInstanceConfigRepository
} from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';

const mocks = vi.hoisted(() => {
  // 共享 setup 可能已加载控制器；清空模块缓存后再隔离持久化依赖。
  vi.resetModules();
  return {
    documents: {} as Record<
      string,
      {
        domain: SystemInstanceConfigDomainDTO['domain'];
        revision: number;
        overrides: Record<string, unknown>;
      }
    >,
    update: vi.fn<SystemInstanceConfigRepository['updateDomainByRevisionCas']>(),
    transaction: vi.fn()
  };
});

// 保留完整的合并、Schema 校验与保存控制器，仅隔离数据库、事务和部署 vendor。
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual, {
    isolated: true,
    mockHandlers: {
      findByDomain: async ({ domain }) => {
        const doc = mocks.documents[domain];
        if (!doc) return null;
        return {
          _id: `${domain}-id`,
          domain: doc.domain,
          schemaVersion: 1,
          revision: doc.revision,
          overrides: doc.overrides,
          explicitDefaultPaths: [],
          updatedAt: new Date()
        };
      },
      updateDomainByRevisionCas: mocks.update
    }
  });
});
vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mocks.transaction
  };
});
vi.mock('@fastgpt/service/common/system/config/schema', () => ({ MongoSystemConfigs: {} }));
vi.mock('@fastgpt/service/env', () => ({ serviceEnv: { STORAGE_VENDOR: 'minio' } }));
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })
  };
});
vi.mock('@fastgpt/service/common/system/migrationCoverageLog', () => ({
  logInstanceConfigRead: vi.fn()
}));

import { batchUpdateDomainConfigs } from '@fastgpt/service/common/system/systemInstanceConfig/controller';

describe('batchUpdateDomainConfigs storage validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.documents = {
      storage: {
        domain: 'storage',
        revision: 3,
        overrides: {
          downloadMode: 'short-redirect',
          externalEndpoint: 'https://storage.example.com'
        }
      },
      site: { domain: 'site', revision: 1, overrides: { name: 'Saved name' } }
    };
    mocks.transaction.mockImplementation(async (write: (tx: unknown) => Promise<unknown>) =>
      write({})
    );
    mocks.update.mockImplementation(async ({ data }) => ({
      _id: `${data.domain}-id`,
      domain: data.domain,
      schemaVersion: 1,
      revision: data.expectedRevision + 1,
      overrides: data.overrides,
      explicitDefaultPaths: data.explicitDefaultPaths ?? [],
      updatedBy: data.updatedBy,
      updatedAt: new Date()
    }));
  });

  it('accepts a CDN-only patch using the existing external endpoint', async () => {
    const [saved] = await batchUpdateDomainConfigs({
      items: [
        {
          domain: 'storage',
          expectedRevision: 3,
          overrides: { cdnEndpoint: 'https://cdn.example.com' }
        }
      ],
      actor: { actor: 'admin' }
    });

    expect(saved.revision).toBe(4);
    expect(saved.effectiveConfig).toMatchObject({
      downloadMode: 'short-redirect',
      externalEndpoint: 'https://storage.example.com',
      cdnEndpoint: 'https://cdn.example.com'
    });
    expect(mocks.update.mock.calls[0][0].data.overrides).toEqual(saved.overrides);
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });

  it('rejects clearing the endpoint of an existing redirect policy before any domain is written', async () => {
    const before = structuredClone(mocks.documents);
    await expect(
      batchUpdateDomainConfigs({
        items: [
          { domain: 'site', expectedRevision: 1, overrides: { name: 'Do not save' } },
          { domain: 'storage', expectedRevision: 3, overrides: { externalEndpoint: '' } }
        ],
        actor: { actor: 'admin' }
      })
    ).rejects.toMatchObject({
      name: 'ApiRequestInputParseError',
      cause: { issues: [expect.objectContaining({ path: ['storage', 'externalEndpoint'] })] }
    });

    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.documents).toEqual(before);
  });
});
