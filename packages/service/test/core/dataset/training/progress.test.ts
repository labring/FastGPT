import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { pauseTeamDatasetTrainingRuns } from '@fastgpt/service/core/dataset/training/mongo/progress';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';

const teamA = new Types.ObjectId('65f000000000000000000201');
const teamB = new Types.ObjectId('65f000000000000000000202');
const tmbId = new Types.ObjectId('65f000000000000000000203');
const datasetA = new Types.ObjectId('65f000000000000000000204');
const datasetB = new Types.ObjectId('65f000000000000000000205');

const createCollection = ({
  teamId = teamA,
  datasetId = teamId === teamA ? datasetA : datasetB,
  name,
  training
}: {
  teamId?: Types.ObjectId;
  datasetId?: Types.ObjectId;
  name: string;
  training?: Record<string, unknown>;
}) =>
  MongoDatasetCollection.create({
    teamId,
    tmbId,
    datasetId,
    name,
    type: DatasetCollectionTypeEnum.file,
    training
  });

describe('team-level dataset training progress locks', () => {
  beforeEach(async () => {
    await Promise.all([
      MongoDatasetCollection.deleteMany({}),
      MongoDatasetData.deleteMany({}),
      datasetQaTrainingService.deleteMany({ teamId: String(teamA) }),
      datasetQaTrainingService.deleteMany({ teamId: String(teamB) })
    ]);
  });

  it.each(['paused_unpaid', 'paused_capacity'] as const)(
    'fences pauseTeamDatasetTrainingRuns (%s) by runId and pauses only active collections with runnable work',
    async (pauseStatus) => {
      const oldPausedAt = new Date('2025-01-01T00:00:00.000Z');
      const existingPausedStatus =
        pauseStatus === 'paused_unpaid' ? 'paused_capacity' : 'paused_unpaid';

      const [
        owned,
        siblingActiveParse,
        siblingActiveQa,
        siblingActiveIndex,
        failedParseOnly,
        failedQaOnly,
        failedIndexOnly,
        alreadyPaused,
        otherTeam
      ] = await Promise.all([
        createCollection({
          name: 'owned',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
            runId: 'run-1',
            parse: { status: 'active' }
          }
        }),
        createCollection({
          name: 'sibling-active-parse',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 2,
            runId: 'run-sibling',
            parse: { status: 'active' }
          }
        }),
        createCollection({
          name: 'sibling-active-qa',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1
          }
        }),
        createCollection({
          name: 'sibling-active-index',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1
          }
        }),
        createCollection({
          name: 'failed-parse-only',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 3,
            parse: { status: 'error', errorMsg: 'Previous failure' }
          }
        }),
        createCollection({
          name: 'failed-qa-only',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 4
          }
        }),
        createCollection({
          name: 'failed-index-only',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 5
          }
        }),
        createCollection({
          name: 'already-paused',
          training: {
            status: existingPausedStatus,
            pausedAt: oldPausedAt,
            usageId: String(new Types.ObjectId()),
            revision: 1
          }
        }),
        createCollection({
          teamId: teamB,
          name: 'other-team',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
            runId: 'run-other',
            parse: { status: 'active' }
          }
        })
      ]);

      await Promise.all([
        datasetQaTrainingService.createMany({
          items: [
            {
              teamId: String(teamA),
              tmbId: String(tmbId),
              datasetId: String(datasetA),
              collectionId: String(siblingActiveQa._id),
              q: 'Runnable QA source',
              status: 'active'
            },
            {
              teamId: String(teamA),
              tmbId: String(tmbId),
              datasetId: String(datasetA),
              collectionId: String(failedQaOnly._id),
              q: 'Failed QA source',
              status: 'error',
              errorMsg: 'QA model error'
            }
          ]
        }),
        MongoDatasetData.create([
          {
            teamId: teamA,
            tmbId,
            datasetId: datasetA,
            collectionId: siblingActiveIndex._id,
            q: 'Runnable index chunk',
            indexStatus: DatasetDataIndexStageEnum.index
          },
          {
            teamId: teamA,
            tmbId,
            datasetId: datasetA,
            collectionId: failedIndexOnly._id,
            q: 'Failed index chunk',
            indexStatus: DatasetDataIndexStageEnum.index,
            indexError: true,
            indexErrorMsg: 'Embedding error'
          }
        ])
      ]);

      // 过期 runId 或跨团队调用必须拒绝，且不能影响任何文档状态。
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(owned._id), runId: 'stale-run' },
          status: pauseStatus
        })
      ).toBe(false);
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamB),
          run: { collectionId: String(owned._id), runId: 'run-1' },
          status: pauseStatus
        })
      ).toBe(false);
      expect(
        (await MongoDatasetCollection.findById(siblingActiveParse._id).lean())?.training
      ).toMatchObject({ status: 'active', runId: 'run-sibling', revision: 2 });

      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(owned._id), runId: 'run-1' },
          status: pauseStatus
        })
      ).toBe(true);
      // 同一 runId 重复调用应短路返回 false。
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(owned._id), runId: 'run-1' },
          status: pauseStatus
        })
      ).toBe(false);

      const [
        ownedAfter,
        siblingParseAfter,
        siblingQaAfter,
        siblingIndexAfter,
        failedParseAfter,
        failedQaAfter,
        failedIndexAfter,
        pausedAfter,
        otherAfter
      ] = await Promise.all([
        MongoDatasetCollection.findById(owned._id).lean(),
        MongoDatasetCollection.findById(siblingActiveParse._id).lean(),
        MongoDatasetCollection.findById(siblingActiveQa._id).lean(),
        MongoDatasetCollection.findById(siblingActiveIndex._id).lean(),
        MongoDatasetCollection.findById(failedParseOnly._id).lean(),
        MongoDatasetCollection.findById(failedQaOnly._id).lean(),
        MongoDatasetCollection.findById(failedIndexOnly._id).lean(),
        MongoDatasetCollection.findById(alreadyPaused._id).lean(),
        MongoDatasetCollection.findById(otherTeam._id).lean()
      ]);

      expect(ownedAfter?.training).toMatchObject({
        status: pauseStatus,
        revision: 2,
        parse: { status: 'active' }
      });
      expect(ownedAfter?.training?.pausedAt).toBeInstanceOf(Date);
      expect(ownedAfter?.training).not.toHaveProperty('runId');

      expect(siblingParseAfter?.training).toMatchObject({
        status: pauseStatus,
        revision: 3,
        parse: { status: 'active' }
      });
      expect(siblingParseAfter?.training?.pausedAt).toEqual(ownedAfter?.training?.pausedAt);
      expect(siblingParseAfter?.training).not.toHaveProperty('runId');

      expect(siblingQaAfter?.training).toMatchObject({ status: pauseStatus, revision: 2 });
      expect(siblingIndexAfter?.training).toMatchObject({ status: pauseStatus, revision: 2 });

      // 仅剩显式失败项（无可执行工作）的集合保持 active，避免误停并在 30 天对账中被清理。
      expect(failedParseAfter?.training).toMatchObject({
        status: 'active',
        revision: 3,
        parse: { status: 'error', errorMsg: 'Previous failure' }
      });
      expect(failedQaAfter?.training).toMatchObject({ status: 'active', revision: 4 });
      expect(failedIndexAfter?.training).toMatchObject({ status: 'active', revision: 5 });

      expect(pausedAfter?.training).toMatchObject({
        status: existingPausedStatus,
        pausedAt: oldPausedAt,
        revision: 1
      });
      expect(otherAfter?.training).toMatchObject({
        status: 'active',
        runId: 'run-other',
        revision: 1
      });
    }
  );

  it('keeps the ownership CAS and team pause atomic in one transaction against concurrent resume', async () => {
    const [owned, sibling] = await Promise.all([
      createCollection({
        name: 'owned-concurrent',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'sibling-concurrent',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      })
    ]);

    const observedDuringTx: Array<string | undefined> = [];
    const originalUpdateMany = MongoDatasetCollection.updateMany.bind(MongoDatasetCollection);
    const updateManySpy = vi
      .spyOn(MongoDatasetCollection, 'updateMany')
      .mockImplementationOnce(async (filter, update, options) => {
        // 事务提交前，外部主库读无法观测到 owned 已暂停，恢复入口不能提前插入改回 active。
        const externalDoc = await MongoDatasetCollection.findById(owned._id).read('primary').lean();
        observedDuringTx.push(externalDoc?.training?.status);
        return originalUpdateMany(filter, update, options);
      });

    try {
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(owned._id), runId: 'run-1' },
          status: 'paused_capacity'
        })
      ).toBe(true);
      expect(observedDuringTx).toEqual(['active']);
      expect((await MongoDatasetCollection.findById(owned._id).lean())?.training).toMatchObject({
        status: 'paused_capacity',
        revision: 2
      });
      expect((await MongoDatasetCollection.findById(sibling._id).lean())?.training).toMatchObject({
        status: 'paused_capacity',
        revision: 2
      });
    } finally {
      updateManySpy.mockRestore();
    }
  });
});
