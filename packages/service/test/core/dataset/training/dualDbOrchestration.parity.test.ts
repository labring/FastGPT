import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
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

  it('rolls back the entire resumed page and emits zero enqueues when OceanBase pause version mismatches mid-page', async () => {
    const bounded = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
    if (!bounded) return;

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
});
