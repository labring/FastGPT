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

  it('startRun enforces single running log and translates concurrent DbUniqueConflictError', async () => {
    const logMocks = createMockLogRepo();
    const failedMocks = createMockFailedRepo();
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const service = new FullTextMigrationService({
      logRepo: logMocks.repo,
      failedRepo: failedMocks.repo,
      now: () => fixedNow
    });

    const created = await service.startRun({
      migrationId: 'mig-new',
      newEngine: 'milvus',
      totalCount: 42
    });
    expect(created).toMatchObject({
      migrationId: 'mig-new',
      newEngine: 'milvus',
      status: 'running',
      totalCount: 42,
      createdAt: fixedNow,
      updatedAt: fixedNow
    });

    // TOCTOU 竞态触发唯一冲突且查到活跃日志 -> 明确提示运行中 migrationId
    const conflict = new DbUniqueConflictError({ table: 'full_text_migration_logs' });
    logMocks.findRunningByEngine.mockResolvedValueOnce(null).mockResolvedValueOnce({
      _id: createEntityId(),
      migrationId: 'mig-other',
      newEngine: 'milvus',
      status: 'running',
      cursor: '',
      totalCount: 10,
      processedCount: 0,
      skippedCount: 0,
      failedCount: 0
    });
    logMocks.create.mockRejectedValueOnce(conflict);
    await expect(
      service.startRun({ migrationId: 'mig-race', newEngine: 'milvus', totalCount: 10 })
    ).rejects.toThrow(/Migration already running \(mig-other\)/);

    // 竞态触发唯一冲突但并发任务已结束 -> 通用重试提示
    logMocks.findRunningByEngine.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    logMocks.create.mockRejectedValueOnce(conflict);
    await expect(
      service.startRun({ migrationId: 'mig-race-2', newEngine: 'milvus', totalCount: 10 })
    ).rejects.toThrow(/already running or just completed/);
  });

  it('resumeRun handles stale/missing updatedAt takeover, read-only dryRun, and error clearing', async () => {
    const logMocks = createMockLogRepo();
    const failedMocks = createMockFailedRepo();
    const fixedNow = new Date('2026-12-01T12:00:00.000Z');
    const service = new FullTextMigrationService({
      logRepo: logMocks.repo,
      failedRepo: failedMocks.repo,
      now: () => fixedNow
    });

    // 1. 历史 running 日志缺失 updatedAt（legacy null）视为僵死可接管，且 dryRun 不写库
    const legacyStaleLog: FullTextMigrationLogDomainDTO = {
      _id: createEntityId(),
      migrationId: 'mig-legacy',
      newEngine: 'milvus',
      status: 'running',
      cursor: '12',
      totalCount: 20,
      processedCount: 12,
      skippedCount: 0,
      failedCount: 0,
      error: 'previous error',
      updatedAt: undefined
    };
    logMocks.findByMigrationId.mockResolvedValueOnce(legacyStaleLog);
    const dryRes = await service.resumeRun({
      migrationId: 'mig-legacy',
      newEngine: 'milvus',
      staleMs: 5 * 60 * 1000,
      dryRun: true
    });
    expect(dryRes).toEqual({ log: legacyStaleLog, staleRunning: true });
    expect(logMocks.updateByMigrationId).not.toHaveBeenCalled();

    // 2. 正式续跑通过 CAS expected 原子接管、将状态置回 running 并传 error: null 清理旧错误
    logMocks.findByMigrationId.mockResolvedValueOnce(legacyStaleLog);
    const liveRes = await service.resumeRun({
      migrationId: 'mig-legacy',
      newEngine: 'milvus',
      staleMs: 5 * 60 * 1000
    });
    expect(liveRes.staleRunning).toBe(true);
    expect(logMocks.updateByMigrationId).toHaveBeenCalledWith({
      migrationId: 'mig-legacy',
      data: {
        status: 'running',
        error: null,
        updatedAt: fixedNow
      },
      expected: {
        status: 'running',
        updatedAt: null
      },
      tx: undefined
    });

    // 2b. 并发接管 CAS 未命中（返回 false）必须拒绝启动循环
    logMocks.findByMigrationId.mockResolvedValueOnce(legacyStaleLog);
    logMocks.updateByMigrationId.mockResolvedValueOnce(false);
    await expect(
      service.resumeRun({
        migrationId: 'mig-legacy',
        newEngine: 'milvus',
        staleMs: 5 * 60 * 1000
      })
    ).rejects.toThrow(/already claimed/);

    // 3. 活跃 running 日志拒绝接管
    logMocks.findByMigrationId.mockResolvedValueOnce({
      ...legacyStaleLog,
      updatedAt: new Date(fixedNow.getTime() - 10_000)
    });
    await expect(
      service.resumeRun({
        migrationId: 'mig-legacy',
        newEngine: 'milvus',
        staleMs: 5 * 60 * 1000
      })
    ).rejects.toThrow(/still running/);

    // 4. 引擎不匹配拒绝续跑
    logMocks.findByMigrationId.mockResolvedValueOnce({
      ...legacyStaleLog,
      status: 'cancelled',
      newEngine: 'pg'
    });
    await expect(
      service.resumeRun({
        migrationId: 'mig-legacy',
        newEngine: 'milvus',
        staleMs: 5 * 60 * 1000
      })
    ).rejects.toThrow(/engine mismatch/);
  });
});
