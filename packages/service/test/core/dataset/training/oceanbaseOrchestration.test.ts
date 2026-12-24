import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type {
  DatasetRepository,
  DatasetTrainingCommitLockOperations,
  DatasetTrainingGateOperations
} from '@fastgpt/dal/db/repos/dataset/repo.type';
import type {
  DatasetCollectionRepository,
  DatasetCollectionTrainingOrchestrationOperations
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

const state = vi.hoisted(() => ({
  obActive: true,
  datasetRepo: {} as Partial<DatasetRepository>,
  datasetGateOps: {} as Partial<DatasetTrainingGateOperations>,
  datasetCommitLock: {} as Partial<DatasetTrainingCommitLockOperations>,
  collectionRepo: {} as Partial<DatasetCollectionRepository>,
  collectionOrch: {} as Partial<DatasetCollectionTrainingOrchestrationOperations>,
  datasetDataRepo: {} as Record<string, unknown>,
  usageRepo: {
    bulkIncrementPoints: vi.fn().mockResolvedValue(1)
  } as Record<string, unknown>,
  usageItemRepo: {
    listTrainingKeysByUsageIds: vi.fn().mockResolvedValue([]),
    createMany: vi.fn().mockResolvedValue(undefined)
  } as Record<string, unknown>,
  qaCountByCollections: vi.fn(),
  qaExists: vi.fn(),
  checkTeamAIPoints: vi.fn(),
  checkDatasetIndexLimit: vi.fn(),
  clearTeamPointsCache: vi.fn(),
  enqueueBatch: vi.fn(),
  afterCommitCallbacks: [] as Array<() => Promise<unknown> | unknown>,
  txCalls: 0
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token.name === 'DatasetRepository') return state.datasetRepo;
      if (token.name === 'DatasetTrainingGateRepository') {
        return state.obActive
          ? state.datasetGateOps
          : {
              findTrainingGate: async (params: {
                teamId: string;
                datasetId: string;
                tx?: DbSession;
              }) => ({
                active: await state.datasetRepo.existsActive!({
                  id: params.datasetId,
                  teamId: params.teamId,
                  useReadReplica: false,
                  tx: params.tx
                })
              })
            };
      }
      if (token.name === 'DatasetTrainingCommitLockRepository') {
        return { lock: state.obActive ? state.datasetCommitLock : undefined };
      }
      if (token.name === 'DatasetCollectionRepository') return state.collectionRepo;
      if (token.name === 'DatasetCollectionTrainingOrchestrationRepository') {
        return { bounded: state.obActive ? state.collectionOrch : undefined };
      }
      if (token.name === 'DatasetDataRepository') return state.datasetDataRepo;
      if (token.name === 'UsageRepository') return state.usageRepo;
      if (token.name === 'UsageItemRepository') return state.usageItemRepo;
      return actual.injectRepo(token);
    }
  };
});

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    resolveTransactionDialect: () => (state.obActive ? 'oceanbase' : 'mongo'),
    runInTransaction: async (fn: (tx: DbSession) => Promise<unknown>) => {
      state.txCalls += 1;
      const managed = actual.createManagedDbSession({
        dialect: state.obActive ? 'oceanbase' : 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        const result = await fn(managed.session);
        await managed.flushAfterCommit();
        return result;
      } catch (error) {
        managed.dispose('aborted');
        throw error;
      }
    }
  };
});

vi.mock('../../../../core/dataset/training/qaService', () => ({
  datasetQaTrainingService: {
    countByCollections: state.qaCountByCollections,
    exists: state.qaExists
  }
}));

vi.mock('../../../../support/permission/teamLimit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../support/permission/teamLimit')>();
  return {
    ...actual,
    checkTeamAIPoints: state.checkTeamAIPoints,
    checkDatasetIndexLimit: state.checkDatasetIndexLimit
  };
});

vi.mock('../../../../support/wallet/sub/utils', () => ({
  teamPoint: {
    clearTeamPointsCache: state.clearTeamPointsCache
  }
}));

vi.mock('@fastgpt/dal/redis/bullmq/services/datasetTraining', () => ({
  datasetTrainingMQService: {
    enqueueBatch: state.enqueueBatch
  }
}));

import {
  drainDatasetTrainingRevocation,
  markDatasetsForDeletion
} from '../../../../core/dataset/delete/mongo/mark';
import { findDatasetTrainingGate } from '../../../../core/dataset/training/mongo/progress';
import {
  pauseTeamDatasetTrainingRuns,
  recoverDatasetTrainingPauses,
  resumeUnpaidDatasetTraining
} from '../../../../core/dataset/training/runtime';
import {
  assertDatasetCollectionWritableDuringSync,
  ensureDatasetCollectionTraining
} from '../../../../core/dataset/training/orchestration';

describe('OceanBase-only dataset training bounded orchestration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.obActive = true;
    state.afterCommitCallbacks = [];
    state.txCalls = 0;
    state.datasetRepo = {};
    state.datasetGateOps = {};
    state.datasetCommitLock = {};
    state.collectionRepo = {};
    state.collectionOrch = {};
    state.datasetDataRepo = {
      findCollectionIdsWithRunnableIndex: vi.fn().mockResolvedValue([]),
      existsTrainingWork: vi.fn().mockResolvedValue(false)
    };
    state.qaCountByCollections.mockResolvedValue([]);
    state.qaExists.mockResolvedValue(false);
    state.checkTeamAIPoints.mockResolvedValue(undefined);
    state.checkDatasetIndexLimit.mockResolvedValue(undefined);
    state.clearTeamPointsCache.mockResolvedValue(undefined);
    state.enqueueBatch.mockResolvedValue(undefined);
  });

  it('keeps MongoDB path untouched while sharing identical observedTrainingPause admission rule', async () => {
    state.obActive = false;
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const pausedAt = new Date('2026-12-22T03:00:00.123Z');
    const markDeleted = vi.fn().mockResolvedValue(undefined);
    const revokeLegacy = vi.fn().mockResolvedValue(undefined);
    const existsActive = vi.fn().mockResolvedValue(true);
    const findTrainingAdmissionById = vi.fn().mockResolvedValue({
      _id: collectionId,
      teamId,
      datasetId,
      training: { status: 'paused_unpaid', pausedAt, usageId: createEntityId() }
    });
    const bumpOrInitializeTraining = vi.fn().mockResolvedValue(true);
    const lockForIndexWrite = vi.fn().mockResolvedValue(true);
    const findRebuildTask = vi.fn().mockResolvedValue(null);
    state.datasetRepo = { markDeleted, existsActive, lockForIndexWrite, findRebuildTask };
    state.collectionRepo = {
      revokeActiveTrainingByDatasets: revokeLegacy,
      findTrainingAdmissionById,
      bumpOrInitializeTraining
    };

    await markDatasetsForDeletion({ teamId, datasetIds: [datasetId] });
    expect(markDeleted).toHaveBeenCalledTimes(1);
    expect(revokeLegacy).toHaveBeenCalledTimes(1);
    expect(state.txCalls).toBe(1);

    await drainDatasetTrainingRevocation({ teamId, datasetIds: [datasetId] });
    await recoverDatasetTrainingPauses();
    expect(await findDatasetTrainingGate({ teamId, datasetId })).toEqual({ active: true });

    // 预读返回真实暂停身份（与 OceanBase 一致）；未传 observedTrainingPause（模拟核额前为 active、写入前刚暂停）不得恢复。
    const observed = await assertDatasetCollectionWritableDuringSync({
      teamId,
      datasetId,
      collectionId
    });
    expect(observed).toEqual({ status: 'paused_unpaid', pausedAt });

    await ensureDatasetCollectionTraining({
      teamId,
      tmbId: createEntityId(),
      datasetId,
      collectionId,
      vectorModelId: 'vec',
      agentModelId: 'llm',
      teamPoints: { totalPoints: 10, usedPoints: 0 },
      hasWork: true
    });
    expect(bumpOrInitializeTraining).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: expect.objectContaining({ kind: 'bump', resume: false })
      })
    );
    expect(state.clearTeamPointsCache).not.toHaveBeenCalled();

    // 观察到同一暂停身份且额度充足时正常恢复并清缓存。
    await ensureDatasetCollectionTraining({
      teamId,
      tmbId: createEntityId(),
      datasetId,
      collectionId,
      vectorModelId: 'vec',
      agentModelId: 'llm',
      teamPoints: { totalPoints: 10, usedPoints: 0 },
      observedTrainingPause: observed,
      hasWork: true
    });
    expect(bumpOrInitializeTraining).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: expect.objectContaining({ kind: 'bump', resume: true })
      })
    );
    expect(state.clearTeamPointsCache).toHaveBeenCalledTimes(1);
  });

  it('commits OceanBase markDeleted in short tx then drains revocations in bounded chunks and pages', async () => {
    const teamId = createEntityId();
    const datasetIds = Array.from({ length: 502 }, () => createEntityId());
    const col1 = createEntityId();
    const col2 = createEntityId();
    const markDeleted = vi.fn().mockResolvedValue(undefined);
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ collectionId: col1, datasetId: datasetIds[0], parseActive: true }],
        nextCursor: col1
      })
      .mockResolvedValueOnce({
        items: [{ collectionId: col2, datasetId: datasetIds[1], parseActive: false }],
        nextCursor: undefined
      })
      .mockResolvedValueOnce({
        items: [],
        nextCursor: undefined
      });
    const revokeCollections = vi.fn().mockResolvedValue(1);
    state.datasetRepo = { markDeleted };
    state.collectionOrch = {
      listActiveTeamTrainingPageForOrchestration: listPage,
      revokeActiveTrainingCollections: revokeCollections
    };

    await markDatasetsForDeletion({ teamId, datasetIds });
    expect(markDeleted).toHaveBeenCalledTimes(1);
    // 502 个 datasetId 按 500 分片为 2 片：第 1 片 2 页 + 第 2 片 1 页。
    expect(listPage).toHaveBeenCalledTimes(3);
    expect(listPage.mock.calls[0]?.[0]).toMatchObject({ includeParsing: true, limit: 500 });
    expect(listPage.mock.calls[0]?.[0].datasetIds).toHaveLength(500);
    expect(listPage.mock.calls[2]?.[0].datasetIds).toHaveLength(2);
    expect(revokeCollections).toHaveBeenCalledTimes(2);
    expect(revokeCollections.mock.calls[0]?.[0].collectionIds).toEqual([col1]);
    expect(revokeCollections.mock.calls[1]?.[0].collectionIds).toEqual([col2]);
    // 1 笔删除决定事务 + 2 笔单页撤销短事务。
    expect(state.txCalls).toBe(3);
  });

  it('rejects outer tx for OceanBase pauseTeamDatasetTrainingRuns and blocks pausing when source dataset is deleted', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const outerTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      await expect(
        pauseTeamDatasetTrainingRuns(
          { teamId, run: { collectionId, runId: 'run-1' } },
          outerTx.session
        )
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      outerTx.dispose('aborted');
    }

    const callOrder: string[] = [];
    const findDatasetIdById = vi.fn().mockResolvedValue(datasetId);
    const pauseOwnedWithDataset = vi.fn().mockImplementation(async () => {
      callOrder.push('collection');
      return datasetId;
    });
    const lockForTrainingCommit = vi.fn().mockImplementation(async () => {
      callOrder.push('dataset');
      return false;
    });
    const setTeamTrainingPause = vi.fn().mockImplementation(async () => {
      callOrder.push('decision');
      return undefined;
    });
    state.collectionRepo = { findDatasetIdById };
    state.datasetCommitLock = { lockForTrainingCommit };
    state.collectionOrch = {
      pauseOwnedTrainingRunWithDatasetId: pauseOwnedWithDataset,
      setTeamTrainingPause
    };

    const paused = await pauseTeamDatasetTrainingRuns({
      teamId,
      run: { collectionId, runId: 'run-1' },
      status: 'paused_unpaid'
    });
    expect(paused).toBe(false);
    expect(findDatasetIdById).toHaveBeenCalledWith({
      teamId,
      collectionId,
      useReadReplica: false
    });
    expect(callOrder).toEqual(['dataset']);
    expect(pauseOwnedWithDataset).not.toHaveBeenCalled();
    expect(setTeamTrainingPause).not.toHaveBeenCalled();
  });

  it('commits pause decision then rolls back drain page when decision is superseded mid-drain', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const colTrigger = createEntityId();
    const colOther = createEntityId();
    const pausedAt = new Date('2026-12-22T01:02:03.456Z');
    const lockOrder: string[] = [];
    const setTeamTrainingPause = vi.fn().mockImplementation(async () => {
      lockOrder.push('decision');
      return {
        status: 'paused_unpaid',
        pausedAt,
        version: 3
      };
    });
    const findTeamTrainingPause = vi.fn().mockResolvedValue({
      status: 'paused_unpaid',
      pausedAt,
      version: 3
    });
    const touchTeamTrainingPause = vi.fn().mockResolvedValue(false);
    const clearTrainingPause = vi.fn().mockResolvedValue(true);
    const pauseTeamCollections = vi.fn().mockResolvedValue(1);
    state.collectionRepo = { findDatasetIdById: vi.fn().mockResolvedValue(datasetId) };
    state.datasetCommitLock = {
      lockForTrainingCommit: vi.fn().mockImplementation(async () => {
        lockOrder.push('dataset');
        return true;
      })
    };
    state.collectionOrch = {
      pauseOwnedTrainingRunWithDatasetId: vi.fn().mockImplementation(async () => {
        lockOrder.push('collection');
        return datasetId;
      }),
      listActiveTeamTrainingPageForOrchestration: vi.fn().mockResolvedValue({
        items: [{ collectionId: colOther, datasetId, parseActive: true }],
        nextCursor: undefined
      }),
      pauseTeamTrainingCollectionsForOrchestration: pauseTeamCollections,
      setTeamTrainingPause,
      findTeamTrainingPause,
      touchTeamTrainingPause,
      clearTrainingPause
    };

    const paused = await pauseTeamDatasetTrainingRuns({
      teamId,
      run: { collectionId: colTrigger, runId: 'run-1' },
      status: 'paused_unpaid'
    });
    expect(paused).toBe(true);
    expect(lockOrder).toEqual(['dataset', 'collection', 'decision']);
    expect(setTeamTrainingPause).toHaveBeenCalledTimes(1);
    expect(touchTeamTrainingPause).toHaveBeenCalledTimes(1);
    // 决定已被替换/清除：不得继续执行 clearTrainingPause。
    expect(clearTrainingPause).not.toHaveBeenCalled();
  });

  it('recovers interrupted OceanBase pause decisions and resumes version-bound pages safely', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const colId = createEntityId();
    const pausedAt = new Date('2026-12-22T02:00:00.000Z');
    const pauseState = { status: 'paused_unpaid' as const, pausedAt, version: 5 };
    const clearTrainingPause = vi.fn().mockResolvedValue(true);
    const touchTeamTrainingPause = vi.fn().mockResolvedValue(true);
    state.collectionRepo = {
      distinctPausedTrainingStatuses: vi.fn().mockResolvedValue(['paused_unpaid']),
      iteratePausedTrainingForResume: async function* () {
        yield {
          _id: colId,
          datasetId,
          training: { status: 'paused_unpaid', pausedAt }
        };
      },
      resumePausedTrainingCas: vi.fn().mockResolvedValue({ parseActive: true })
    };
    state.datasetRepo = {
      findRebuildTask: vi.fn().mockResolvedValue(null)
    };
    state.collectionOrch = {
      listActiveTeamTrainingPageForOrchestration: vi.fn().mockResolvedValue({
        items: [{ collectionId: colId, datasetId, parseActive: true }],
        nextCursor: undefined
      }),
      pauseTeamTrainingCollectionsForOrchestration: vi.fn().mockResolvedValue(1),
      iterateTrainingPauseTeamIds: async function* () {
        yield teamId;
      },
      findTeamTrainingPause: vi.fn().mockResolvedValue(pauseState),
      touchTeamTrainingPause,
      clearTrainingPause,
      findTeamTrainingPauseState: vi
        .fn()
        .mockResolvedValueOnce({ ...pauseState, gateVersion: 2 })
        .mockResolvedValueOnce({ version: 6, gateVersion: 2 }),
      touchTeamTrainingPauseVersion: vi.fn().mockResolvedValue(true)
    };

    await recoverDatasetTrainingPauses();
    expect(touchTeamTrainingPause).toHaveBeenCalledTimes(1);
    expect(clearTrainingPause).toHaveBeenCalledTimes(1);

    // 清除后发现版本从 5 变为 6（并发新暂停），必须中止，不得误唤醒集合。
    await resumeUnpaidDatasetTraining({ teamId });
    expect(state.collectionRepo.resumePausedTrainingCas).not.toHaveBeenCalled();
    expect(state.enqueueBatch).not.toHaveBeenCalled();
  });

  it('guards OceanBase ensureDatasetCollectionTraining with observed pause identity and active team pause', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const pausedAt = new Date('2026-12-22T03:00:00.123Z');
    const bumpWithGuard = vi.fn().mockResolvedValue(true);
    state.datasetRepo = {
      findRebuildTask: vi.fn().mockResolvedValue(null),
      lockForIndexWrite: vi.fn().mockResolvedValue(true)
    };
    state.collectionRepo = {
      findTrainingAdmissionById: vi.fn().mockResolvedValue({
        _id: collectionId,
        teamId,
        datasetId,
        training: { status: 'paused_unpaid', pausedAt, usageId: createEntityId() }
      })
    };
    state.collectionOrch = {
      bumpTrainingWithPauseGuard: bumpWithGuard,
      findTeamTrainingPause: vi.fn().mockResolvedValue({
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    };

    const observed = await assertDatasetCollectionWritableDuringSync({
      teamId,
      datasetId,
      collectionId
    });
    expect(observed).toEqual({ status: 'paused_unpaid', pausedAt });

    await ensureDatasetCollectionTraining({
      teamId,
      tmbId: createEntityId(),
      datasetId,
      collectionId,
      vectorModelId: 'vec',
      agentModelId: 'llm',
      teamPoints: { totalPoints: 100, usedPoints: 0 },
      observedTrainingPause: observed,
      hasWork: true
    });
    expect(bumpWithGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        resume: false
      })
    );
  });
});
