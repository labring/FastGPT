import { beforeEach, describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { pauseTeamDatasetTrainingRuns } from '@fastgpt/service/core/dataset/training/mongo/progress';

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
    await MongoDatasetCollection.deleteMany({});
  });

  it.each(['paused_unpaid', 'paused_capacity'] as const)(
    'fences pauseTeamDatasetTrainingRuns (%s) by runId and pauses only active collections of the team',
    async (pauseStatus) => {
      const oldPausedAt = new Date('2025-01-01T00:00:00.000Z');
      const existingPausedStatus =
        pauseStatus === 'paused_unpaid' ? 'paused_capacity' : 'paused_unpaid';

      const [owned, siblingActive, existingError, alreadyPaused, otherTeam] = await Promise.all([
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
          name: 'sibling-active',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 2,
            runId: 'run-sibling',
            parse: { status: 'active' }
          }
        }),
        createCollection({
          name: 'existing-error',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 3,
            parse: { status: 'error', errorMsg: 'Previous failure' }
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
        (await MongoDatasetCollection.findById(siblingActive._id).lean())?.training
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

      const [ownedAfter, siblingAfter, errorAfter, pausedAfter, otherAfter] = await Promise.all([
        MongoDatasetCollection.findById(owned._id).lean(),
        MongoDatasetCollection.findById(siblingActive._id).lean(),
        MongoDatasetCollection.findById(existingError._id).lean(),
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

      expect(siblingAfter?.training).toMatchObject({
        status: pauseStatus,
        revision: 3,
        parse: { status: 'active' }
      });
      expect(siblingAfter?.training?.pausedAt).toEqual(ownedAfter?.training?.pausedAt);
      expect(siblingAfter?.training).not.toHaveProperty('runId');

      expect(errorAfter?.training).toMatchObject({
        status: pauseStatus,
        parse: { status: 'error', errorMsg: 'Previous failure' }
      });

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
});
