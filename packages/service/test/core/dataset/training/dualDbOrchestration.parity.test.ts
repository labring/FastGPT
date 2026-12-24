import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionRepoToken,
  DatasetCollectionTrainingOrchestrationRepoToken
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { createContractBackends, type ContractBackendContext } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';

const mocks = vi.hoisted(() => ({
  checkTeamAIPoints: vi.fn(),
  checkDatasetIndexLimit: vi.fn(),
  clearTeamPointsCache: vi.fn(),
  enqueueBatch: vi.fn()
}));

vi.mock('../../../../support/permission/teamLimit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../support/permission/teamLimit')>();
  return {
    ...actual,
    checkTeamAIPoints: mocks.checkTeamAIPoints,
    checkDatasetIndexLimit: mocks.checkDatasetIndexLimit
  };
});

vi.mock('../../../../support/wallet/sub/utils', () => ({
  teamPoint: {
    clearTeamPointsCache: mocks.clearTeamPointsCache
  }
}));

vi.mock('@fastgpt/dal/redis/bullmq/services/datasetTraining', () => ({
  datasetTrainingMQService: {
    enqueueBatch: mocks.enqueueBatch
  }
}));

import {
  drainDatasetTrainingRevocation,
  markDatasetsForDeletion
} from '../../../../core/dataset/delete/mongo/mark';
import {
  pauseTeamDatasetTrainingRuns,
  recoverDatasetTrainingPauses,
  resumeUnpaidDatasetTraining
} from '../../../../core/dataset/training/runtime';
import { datasetQaTrainingService } from '../../../../core/dataset/training/qaService';

const requiredMongoNames = new Set([
  'datasets',
  'dataset_collections',
  'dataset_datas',
  'dataset_qa_trainings'
]);
const requiredObTables = [
  'datasets',
  'dataset_ancestors',
  'dataset_collections',
  'dataset_collection_tag_values',
  'dataset_training_pauses',
  'dataset_datas',
  'dataset_data_indexes',
  'dataset_qa_trainings'
] as const;

const backends = createContractBackends({
  mongoCollections: coreMongoCollections.filter((col) => requiredMongoNames.has(col.name)),
  oceanBaseTables: requiredObTables,
  oceanBaseDdls: coreOceanBaseDdls.filter((ddl) =>
    requiredObTables.some((table) => ddl.includes(`CREATE TABLE IF NOT EXISTS \`${table}\``))
  )
});

describe.each(backends)('Dataset training dual-DB Service parity ($name)', (backend) => {
  let ctx!: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
    vi.clearAllMocks();
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    mocks.clearTeamPointsCache.mockResolvedValue(undefined);
    mocks.enqueueBatch.mockResolvedValue(undefined);
  });

  it('keeps pause, resume, and deletion replay observable outcomes aligned across MongoDB and OceanBase', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const usageId = createEntityId();
    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);

    const ds1 = await datasetRepo.create({
      data: { teamId, tmbId, type: DatasetTypeEnum.dataset, avatar: '', name: 'ds-1', intro: '' }
    });
    const ds2 = await datasetRepo.create({
      data: { teamId, tmbId, type: DatasetTypeEnum.dataset, avatar: '', name: 'ds-2', intro: '' }
    });
    const otherDs = await datasetRepo.create({
      data: {
        teamId: otherTeamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 'other-ds',
        intro: ''
      }
    });

    const [ownerCol, parseSiblingCol, qaSiblingCol, promotingCol, otherTeamCol] =
      await collectionRepo.createMany({
        items: [
          {
            teamId,
            datasetId: ds1._id,
            tmbId,
            name: 'owner',
            nameSortKey: 'owner',
            type: DatasetCollectionTypeEnum.file,
            training: { status: 'active', usageId, revision: 1, runId: 'run-owner' }
          },
          {
            teamId,
            datasetId: ds2._id,
            tmbId,
            name: 'parse-sibling',
            nameSortKey: 'parse-sibling',
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'active',
              usageId,
              revision: 1,
              runId: 'run-parse',
              parse: { status: 'active' }
            }
          },
          {
            teamId,
            datasetId: ds2._id,
            tmbId,
            name: 'qa-sibling',
            nameSortKey: 'qa-sibling',
            type: DatasetCollectionTypeEnum.file,
            training: { status: 'active', usageId, revision: 1, runId: 'run-qa' }
          },
          {
            teamId,
            datasetId: ds1._id,
            tmbId,
            name: 'promoting',
            nameSortKey: 'promoting',
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'active',
              usageId,
              revision: 1,
              runId: 'run-promote',
              parse: { status: 'active', parseRunId: 'parse-run-1' }
            }
          },
          {
            teamId: otherTeamId,
            datasetId: otherDs._id,
            tmbId,
            name: 'other-team',
            nameSortKey: 'other-team',
            type: DatasetCollectionTypeEnum.file,
            training: { status: 'active', usageId, revision: 1, runId: 'run-other' }
          }
        ]
      });

    await datasetQaTrainingService.createMany({
      items: [
        {
          teamId,
          datasetId: ds2._id,
          collectionId: qaSiblingCol._id,
          tmbId,
          q: 'Active QA',
          status: 'active'
        }
      ]
    });

    // 过期执行权与跨团队暂停均被拒绝。
    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId,
        run: { collectionId: ownerCol._id, runId: 'stale-run' },
        status: 'paused_unpaid'
      })
    ).toBe(false);
    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: otherTeamId,
        run: { collectionId: ownerCol._id, runId: 'run-owner' },
        status: 'paused_unpaid'
      })
    ).toBe(false);

    // 合法暂停：本团队源集合、待解析与有可执行 QA 的跨库兄弟集合均暂停；已提交暂存转正集合和别队不受影响。
    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId,
        run: { collectionId: ownerCol._id, runId: 'run-owner' },
        status: 'paused_unpaid'
      })
    ).toBe(true);

    expect((await collectionRepo.findById({ id: ownerCol._id, teamId }))?.training?.status).toBe(
      'paused_unpaid'
    );
    expect(
      (await collectionRepo.findById({ id: parseSiblingCol._id, teamId }))?.training?.status
    ).toBe('paused_unpaid');
    expect(
      (await collectionRepo.findById({ id: qaSiblingCol._id, teamId }))?.training?.status
    ).toBe('paused_unpaid');
    expect(
      (await collectionRepo.findById({ id: promotingCol._id, teamId }))?.training?.status
    ).toBe('active');
    expect(
      (await collectionRepo.findById({ id: otherTeamCol._id, teamId: otherTeamId }))?.training
        ?.status
    ).toBe('active');

    // 额度恢复：暂停集合全部回到 active，仅对有可执行工作的兄弟集合（parse + QA）投递唤醒。
    await resumeUnpaidDatasetTraining({ teamId, refreshBalance: true });
    expect((await collectionRepo.findById({ id: ownerCol._id, teamId }))?.training?.status).toBe(
      'active'
    );
    expect(
      (await collectionRepo.findById({ id: parseSiblingCol._id, teamId }))?.training?.status
    ).toBe('active');
    expect(
      (await collectionRepo.findById({ id: qaSiblingCol._id, teamId }))?.training?.status
    ).toBe('active');
    expect(mocks.enqueueBatch).toHaveBeenCalledTimes(1);
    const wokenIds = mocks.enqueueBatch.mock.calls[0]?.[0] as string[];
    expect([...wokenIds].sort()).toEqual([parseSiblingCol._id, qaSiblingCol._id].sort());

    // 删除标记 + 重放撤权：清掉目标知识库持权集合的 runId（含已提交暂存转正集合），保留 parseRunId；重放幂等。
    await markDatasetsForDeletion({ teamId, datasetIds: [ds1._id] });
    await drainDatasetTrainingRevocation({ teamId, datasetIds: [ds1._id] });
    const afterDelete = await collectionRepo.findById({ id: promotingCol._id, teamId });
    expect(afterDelete?.training?.runId).toBeUndefined();
    expect(afterDelete?.training?.parse?.parseRunId).toBe('parse-run-1');
    const revAfterFirstDrain = afterDelete?.training?.revision;

    await drainDatasetTrainingRevocation({ teamId, datasetIds: [ds1._id] });
    expect(
      (await collectionRepo.findById({ id: promotingCol._id, teamId }))?.training?.revision
    ).toBe(revAfterFirstDrain);

    // 源库已删后，即使仍有 OceanBase 编排能力也不得借旧集合暂停别队或同队未删库。
    if (injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded) {
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId,
          run: { collectionId: promotingCol._id, runId: 'run-promote' },
          status: 'paused_unpaid'
        })
      ).toBe(false);
    }
  });
});

const obBackends = backends.filter((b) => b.dialect === 'oceanbase');

describe.each(obBackends)('Dataset training OceanBase-only orchestration ($name)', (backend) => {
  let ctx!: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
    vi.clearAllMocks();
    mocks.checkTeamAIPoints.mockResolvedValue(undefined);
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    mocks.clearTeamPointsCache.mockResolvedValue(undefined);
    mocks.enqueueBatch.mockResolvedValue(undefined);
  });

  it('rolls back the entire resumed page and emits zero enqueues when OceanBase pause version mismatches mid-page', async () => {
    const bounded = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
    expect(bounded).toBeDefined();
    if (!bounded) throw new Error('Expected OceanBase bounded orchestration');

    const teamId = createEntityId();
    const tmbId = createEntityId();
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T07:00:00.123Z');
    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);

    const ds = await datasetRepo.create({
      data: { teamId, tmbId, type: DatasetTypeEnum.dataset, avatar: '', name: 'rb-ds', intro: '' }
    });
    const [colA, colB] = await collectionRepo.createMany({
      items: [
        {
          teamId,
          datasetId: ds._id,
          tmbId,
          name: 'rb-a',
          nameSortKey: 'rb-a',
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'paused_unpaid',
            pausedAt,
            usageId,
            revision: 2,
            parse: { status: 'active' }
          }
        },
        {
          teamId,
          datasetId: ds._id,
          tmbId,
          name: 'rb-b',
          nameSortKey: 'rb-b',
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'paused_unpaid',
            pausedAt,
            usageId,
            revision: 2,
            parse: { status: 'active' }
          }
        }
      ]
    });
    await bounded.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt });

    const realCollectionRepo = resolveRepoInstance(DatasetCollectionRepoToken);
    const origResumeCas = realCollectionRepo.resumePausedTrainingCas.bind(realCollectionRepo);
    let updatedInsideTx = 0;
    const resumeSpy = vi
      .spyOn(realCollectionRepo, 'resumePausedTrainingCas')
      .mockImplementation(async (params) => {
        const res = await origResumeCas(params);
        if (res) updatedInsideTx += 1;
        return res;
      });
    const origTouchVersion = bounded.touchTeamTrainingPauseVersion.bind(bounded);
    let touchCalls = 0;
    let touchResult: boolean | undefined;
    const touchSpy = vi
      .spyOn(bounded, 'touchTeamTrainingPauseVersion')
      .mockImplementation(async (params) => {
        touchCalls += 1;
        const result = await origTouchVersion({ ...params, version: params.version + 99 });
        touchResult = result;
        return result;
      });

    try {
      await resumeUnpaidDatasetTraining({ teamId });
    } finally {
      resumeSpy.mockRestore();
      touchSpy.mockRestore();
    }

    // 确认事务内两条集合条件更新均已命中，随后版本失配触发真实生产回滚。
    expect(updatedInsideTx).toBe(2);
    expect(touchCalls).toBe(1);
    expect(touchResult).toBe(false);
    expect(await collectionRepo.findById({ id: colA._id, teamId })).toMatchObject({
      training: { status: 'paused_unpaid', revision: 2 }
    });
    expect(await collectionRepo.findById({ id: colB._id, teamId })).toMatchObject({
      training: { status: 'paused_unpaid', revision: 2 }
    });
    expect(mocks.enqueueBatch).not.toHaveBeenCalled();
  });

  it('continues past raw read-only 4012 timeouts while still stopping on DbTransactionOutcomeUnknownError', async () => {
    const bounded = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
    expect(bounded).toBeDefined();
    if (!bounded) throw new Error('Expected OceanBase bounded orchestration');

    const [teamA, teamB] = [createEntityId(), createEntityId()].sort() as [string, string];
    const tmbId = createEntityId();
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T08:00:00.123Z');
    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);

    const dsA = await datasetRepo.create({
      data: {
        teamId: teamA,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 't4012-a',
        intro: ''
      }
    });
    const dsB = await datasetRepo.create({
      data: {
        teamId: teamB,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 't4012-b',
        intro: ''
      }
    });
    const [colA, colB] = await collectionRepo.createMany({
      items: [
        {
          teamId: teamA,
          datasetId: dsA._id,
          tmbId,
          name: 'col-a',
          nameSortKey: 'col-a',
          type: DatasetCollectionTypeEnum.file,
          training: { status: 'active', usageId, revision: 1, runId: 'run-a' }
        },
        {
          teamId: teamB,
          datasetId: dsB._id,
          tmbId,
          name: 'col-b',
          nameSortKey: 'col-b',
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active' }
          }
        }
      ]
    });

    const rawReadTimeout = Object.assign(new Error('Timeout'), { errno: 4012 });

    // 1. 首次暂停决定已提交后，drain 分页只读 4012 不得向 Worker 抛错，保留决定供恢复任务接管。
    const origListPage = bounded.listActiveTeamTrainingPageForOrchestration.bind(bounded);
    const listPageSpy = vi
      .spyOn(bounded, 'listActiveTeamTrainingPageForOrchestration')
      .mockRejectedValueOnce(rawReadTimeout);
    try {
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: teamA,
          run: { collectionId: colA._id, runId: 'run-a' },
          status: 'paused_unpaid'
        })
      ).toBe(true);
    } finally {
      listPageSpy.mockRestore();
    }
    expect(await bounded.findTeamTrainingPause({ teamId: teamA })).toBeDefined();

    // 2. 双团队定时恢复：A 的非事务点读或分页遇到原始 4012 时，必须继续完成 B 的暂停并清除 B 的决定。
    await bounded.setTeamTrainingPause({ teamId: teamB, status: 'paused_unpaid', pausedAt });
    const origFindPause = bounded.findTeamTrainingPause.bind(bounded);
    let injectedFindA = false;
    const findPauseSpy = vi
      .spyOn(bounded, 'findTeamTrainingPause')
      .mockImplementation(async (params) => {
        if (params.teamId === teamA && !injectedFindA) {
          injectedFindA = true;
          throw rawReadTimeout;
        }
        return origFindPause(params);
      });
    try {
      await recoverDatasetTrainingPauses();
    } finally {
      findPauseSpy.mockRestore();
    }
    expect(injectedFindA).toBe(true);
    expect(await bounded.findTeamTrainingPause({ teamId: teamA })).toBeDefined();
    expect(await bounded.findTeamTrainingPause({ teamId: teamB })).toBeUndefined();
    expect((await collectionRepo.findById({ id: colB._id, teamId: teamB }))?.training?.status).toBe(
      'paused_unpaid'
    );

    // 3. 对照组：分页只读 4012 同样继续处理后续团队 B，而明确的 DbTransactionOutcomeUnknownError 必须立即上抛中止。
    await bounded.setTeamTrainingPause({ teamId: teamB, status: 'paused_unpaid', pausedAt });
    let injectedPageA = false;
    const pageSpy2 = vi
      .spyOn(bounded, 'listActiveTeamTrainingPageForOrchestration')
      .mockImplementation(async (params) => {
        if (params.teamId === teamA && !injectedPageA) {
          injectedPageA = true;
          throw rawReadTimeout;
        }
        return origListPage(params);
      });
    try {
      await recoverDatasetTrainingPauses();
    } finally {
      pageSpy2.mockRestore();
    }
    expect(injectedPageA).toBe(true);
    expect(await bounded.findTeamTrainingPause({ teamId: teamA })).toBeDefined();
    expect(await bounded.findTeamTrainingPause({ teamId: teamB })).toBeUndefined();

    await bounded.setTeamTrainingPause({ teamId: teamB, status: 'paused_unpaid', pausedAt });
    const unknownCommitError = new DbTransactionOutcomeUnknownError(
      Object.assign(new Error('Commit outcome unknown'), { errno: 6225 }),
      'dataset_training_pauses commit outcome unknown'
    );
    const origClear = bounded.clearTrainingPause.bind(bounded);
    let clearCalls = 0;
    const clearSpy = vi.spyOn(bounded, 'clearTrainingPause').mockImplementation(async (params) => {
      clearCalls += 1;
      if (clearCalls === 1) {
        throw unknownCommitError;
      }
      return origClear(params);
    });
    try {
      await expect(recoverDatasetTrainingPauses()).rejects.toBe(unknownCommitError);
    } finally {
      clearSpy.mockRestore();
    }
    expect(clearCalls).toBe(1);
    expect(await bounded.findTeamTrainingPause({ teamId: teamA })).toBeDefined();
    expect(await bounded.findTeamTrainingPause({ teamId: teamB })).toBeDefined();
  });
});
