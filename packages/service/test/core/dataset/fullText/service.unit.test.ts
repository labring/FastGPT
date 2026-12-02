import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type {
  FullTextMigrationFailedDomainDTO,
  FullTextMigrationFailedRepository
} from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo.type';
import type {
  FullTextMigrationLogDomainDTO,
  FullTextMigrationLogRepository
} from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo.type';
import { FullTextMigrationService } from '@fastgpt/service/core/dataset/fullText/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockLogRepo = () => {
  const findByMigrationId = vi.fn<FullTextMigrationLogRepository['findByMigrationId']>(
    async () => null
  );
  const findRunningByEngine = vi.fn<FullTextMigrationLogRepository['findRunningByEngine']>(
    async () => null
  );
  const create = vi.fn<FullTextMigrationLogRepository['create']>(
    async ({ data }): Promise<FullTextMigrationLogDomainDTO> => ({
      _id: data._id ?? createEntityId(),
      migrationId: data.migrationId,
      newEngine: data.newEngine,
      status: data.status ?? 'running',
      cursor: data.cursor ?? '',
      totalCount: data.totalCount ?? 0,
      processedCount: data.processedCount ?? 0,
      skippedCount: data.skippedCount ?? 0,
      failedCount: data.failedCount ?? 0,
      error: data.error,
      updatedAt: data.updatedAt,
      createdAt: data.createdAt
    })
  );
  const updateByMigrationId = vi.fn<FullTextMigrationLogRepository['updateByMigrationId']>(
    async () => true
  );

  const repo: FullTextMigrationLogRepository = {
    findByMigrationId,
    findRunningByEngine,
    create,
    updateByMigrationId
  };

  return { repo, findByMigrationId, findRunningByEngine, create, updateByMigrationId };
};

const createMockFailedRepo = () => {
  const listByMigrationId = vi.fn<FullTextMigrationFailedRepository['listByMigrationId']>(
    async () => []
  );
  const upsertMany = vi.fn<FullTextMigrationFailedRepository['upsertMany']>(async () => undefined);
  const deleteByDataIds = vi.fn<FullTextMigrationFailedRepository['deleteByDataIds']>(
    async () => 0
  );

  const repo: FullTextMigrationFailedRepository = {
    listByMigrationId,
    upsertMany,
    deleteByDataIds
  };

  return { repo, listByMigrationId, upsertMany, deleteByDataIds };
};

describe('FullTextMigrationService (DI unit tests)', () => {
  it('delegates log lookup, creation, and updates with injected clock and tx/useReadReplica forwarding', async () => {
    const logMocks = createMockLogRepo();
    const failedMocks = createMockFailedRepo();
    const fixedNow = new Date('2026-12-01T10:00:00.000Z');
    const explicitTime = new Date('2026-12-01T08:00:00.000Z');
    const fakeTx = createTestDbSession();

    const service = new FullTextMigrationService({
      logRepo: logMocks.repo,
      failedRepo: failedMocks.repo,
      now: () => fixedNow
    });

    const sampleLog: FullTextMigrationLogDomainDTO = {
      _id: createEntityId(),
      migrationId: 'mig-1',
      newEngine: 'milvus',
      status: 'running',
      cursor: '10',
      totalCount: 100,
      processedCount: 10,
      skippedCount: 0,
      failedCount: 0,
      updatedAt: fixedNow,
      createdAt: fixedNow
    };
    logMocks.findByMigrationId.mockResolvedValueOnce(sampleLog);
    logMocks.findRunningByEngine.mockResolvedValueOnce(sampleLog);

    expect(
      await service.findLogByMigrationId({
        migrationId: 'mig-1',
        tx: fakeTx,
        useReadReplica: true
      })
    ).toEqual(sampleLog);
    expect(logMocks.findByMigrationId).toHaveBeenCalledWith({
      migrationId: 'mig-1',
      tx: fakeTx,
      useReadReplica: true
    });

    expect(
      await service.findRunningLog({
        newEngine: 'milvus',
        tx: fakeTx,
        useReadReplica: true
      })
    ).toEqual(sampleLog);
    expect(logMocks.findRunningByEngine).toHaveBeenCalledWith({
      newEngine: 'milvus',
      tx: fakeTx,
      useReadReplica: true
    });

    const created = await service.createLog({
      data: {
        migrationId: 'mig-2',
        newEngine: 'milvus',
        totalCount: 50
      },
      tx: fakeTx
    });
    expect(created.createdAt).toEqual(fixedNow);
    expect(created.updatedAt).toEqual(fixedNow);
    expect(logMocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        migrationId: 'mig-2',
        newEngine: 'milvus',
        totalCount: 50,
        createdAt: fixedNow,
        updatedAt: fixedNow
      }),
      tx: fakeTx
    });

    await service.createLog({
      data: {
        migrationId: 'mig-3',
        newEngine: 'milvus',
        createdAt: explicitTime,
        updatedAt: explicitTime
      }
    });
    expect(logMocks.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        migrationId: 'mig-3',
        createdAt: explicitTime,
        updatedAt: explicitTime
      }),
      tx: undefined
    });

    expect(
      await service.updateLog({
        migrationId: 'mig-2',
        data: { status: 'done', processedCount: 50 },
        tx: fakeTx
      })
    ).toBe(true);
    expect(logMocks.updateByMigrationId).toHaveBeenCalledWith({
      migrationId: 'mig-2',
      data: {
        status: 'done',
        processedCount: 50,
        updatedAt: fixedNow
      },
      tx: fakeTx
    });
  });

  it('propagates DbUniqueConflictError from log repository on concurrent create/resume', async () => {
    const logMocks = createMockLogRepo();
    const failedMocks = createMockFailedRepo();
    const service = new FullTextMigrationService({
      logRepo: logMocks.repo,
      failedRepo: failedMocks.repo
    });

    const conflict = new DbUniqueConflictError({ table: 'full_text_migration_logs' });
    logMocks.create.mockRejectedValueOnce(conflict);
    await expect(
      service.createLog({
        data: { migrationId: 'mig-dup', newEngine: 'milvus' }
      })
    ).rejects.toBe(conflict);

    logMocks.updateByMigrationId.mockRejectedValueOnce(conflict);
    await expect(
      service.updateLog({
        migrationId: 'mig-dup',
        data: { status: 'running' }
      })
    ).rejects.toBe(conflict);
  });

  it('delegates failed row listing, batch upsert with getErrText/clock, and empty-input tx forwarding', async () => {
    const logMocks = createMockLogRepo();
    const failedMocks = createMockFailedRepo();
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const fakeTx = createTestDbSession();

    const service = new FullTextMigrationService({
      logRepo: logMocks.repo,
      failedRepo: failedMocks.repo,
      now: () => fixedNow
    });

    const sampleFailed: FullTextMigrationFailedDomainDTO = {
      _id: createEntityId(),
      migrationId: 'mig-1',
      dataId: '101',
      error: 'timeout',
      createdAt: fixedNow
    };
    failedMocks.listByMigrationId.mockResolvedValueOnce([sampleFailed]);

    expect(
      await service.listFailedRows({
        migrationId: 'mig-1',
        tx: fakeTx,
        useReadReplica: true
      })
    ).toEqual([sampleFailed]);
    expect(failedMocks.listByMigrationId).toHaveBeenCalledWith({
      migrationId: 'mig-1',
      tx: fakeTx,
      useReadReplica: true
    });

    await service.recordFailedRows({
      migrationId: 'mig-1',
      dataIds: ['101', '102'],
      error: new Error('Milvus OOM'),
      tx: fakeTx
    });
    expect(failedMocks.upsertMany).toHaveBeenCalledWith({
      items: [
        { migrationId: 'mig-1', dataId: '101', error: 'Milvus OOM', createdAt: fixedNow },
        { migrationId: 'mig-1', dataId: '102', error: 'Milvus OOM', createdAt: fixedNow }
      ],
      tx: fakeTx
    });

    // 空数组仍委托至仓储层，保证跨方言/跨数据源 tx fail-closed 校验不被旁路。
    await service.recordFailedRows({
      migrationId: 'mig-1',
      dataIds: [],
      error: 'ignored',
      tx: fakeTx
    });
    expect(failedMocks.upsertMany).toHaveBeenLastCalledWith({
      items: [],
      tx: fakeTx
    });

    failedMocks.deleteByDataIds.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    expect(
      await service.clearFailedRows({
        migrationId: 'mig-1',
        dataIds: ['101', '102'],
        tx: fakeTx
      })
    ).toBe(2);
    expect(
      await service.clearFailedRows({
        migrationId: 'mig-1',
        dataIds: [],
        tx: fakeTx
      })
    ).toBe(0);
    expect(failedMocks.deleteByDataIds).toHaveBeenLastCalledWith({
      migrationId: 'mig-1',
      dataIds: [],
      tx: fakeTx
    });
  });
});
