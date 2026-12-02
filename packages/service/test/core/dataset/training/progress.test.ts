import { beforeEach, describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import {
  failTeamDatasetTrainingParses,
  pauseTeamDatasetTrainingRuns
} from '@fastgpt/service/core/dataset/training/mongo/progress';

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

  it('fences pauseTeamDatasetTrainingRuns by runId and pauses only active collections of the team', async () => {
    const oldPausedAt = new Date('2025-01-01T00:00:00.000Z');
    const usageId = String(new Types.ObjectId());

    const [owned, siblingActive, alreadyPaused, otherTeam] = await Promise.all([
      createCollection({
        name: 'owned',
        training: {
          status: 'active',
          usageId,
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
        name: 'already-paused',
        training: {
          status: 'paused_unpaid',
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
        run: { collectionId: String(owned._id), runId: 'stale-run' }
      })
    ).toBe(false);
    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamB),
        run: { collectionId: String(owned._id), runId: 'run-1' }
      })
    ).toBe(false);
    expect(
      (await MongoDatasetCollection.findById(siblingActive._id).lean())?.training
    ).toMatchObject({ status: 'active', runId: 'run-sibling', revision: 2 });

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' }
      })
    ).toBe(true);

    const [ownedAfter, siblingAfter, pausedAfter, otherAfter] = await Promise.all([
      MongoDatasetCollection.findById(owned._id).lean(),
      MongoDatasetCollection.findById(siblingActive._id).lean(),
      MongoDatasetCollection.findById(alreadyPaused._id).lean(),
      MongoDatasetCollection.findById(otherTeam._id).lean()
    ]);

    expect(ownedAfter?.training).toMatchObject({
      status: 'paused_unpaid',
      revision: 2,
      parse: { status: 'active' }
    });
    expect(ownedAfter?.training?.pausedAt).toBeInstanceOf(Date);
    expect(ownedAfter?.training).not.toHaveProperty('runId');

    expect(siblingAfter?.training).toMatchObject({
      status: 'paused_unpaid',
      revision: 3,
      parse: { status: 'active' }
    });
    expect(siblingAfter?.training?.pausedAt).toEqual(ownedAfter?.training?.pausedAt);
    expect(siblingAfter?.training).not.toHaveProperty('runId');

    expect(pausedAfter?.training).toMatchObject({
      status: 'paused_unpaid',
      pausedAt: oldPausedAt,
      revision: 1
    });
    expect(otherAfter?.training).toMatchObject({
      status: 'active',
      runId: 'run-other',
      revision: 1
    });
  });

  it('fences failTeamDatasetTrainingParses by runId and fails only active parses of the team', async () => {
    const errorMsg = 'Team dataset capacity full';

    const [owned, siblingActiveParse, existingError, activeIndexOnly, pausedParse, otherTeam] =
      await Promise.all([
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
          name: 'sibling-parse',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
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
          name: 'active-index-only',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1
          }
        }),
        createCollection({
          name: 'paused-parse',
          training: {
            status: 'paused_unpaid',
            pausedAt: new Date(),
            usageId: String(new Types.ObjectId()),
            revision: 1,
            parse: { status: 'active' }
          }
        }),
        createCollection({
          teamId: teamB,
          name: 'other-team',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
            parse: { status: 'active' }
          }
        })
      ]);

    expect(
      await failTeamDatasetTrainingParses({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'stale-run' },
        errorMsg
      })
    ).toBe(false);
    expect(
      await failTeamDatasetTrainingParses({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        errorMsg
      })
    ).toBe(true);
    // 已转入 error 后重复调用必须短路返回 false。
    expect(
      await failTeamDatasetTrainingParses({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        errorMsg: 'Duplicate overwrite'
      })
    ).toBe(false);

    const [ownedAfter, siblingAfter, existingAfter, indexOnlyAfter, pausedAfter, otherAfter] =
      await Promise.all([
        MongoDatasetCollection.findById(owned._id).lean(),
        MongoDatasetCollection.findById(siblingActiveParse._id).lean(),
        MongoDatasetCollection.findById(existingError._id).lean(),
        MongoDatasetCollection.findById(activeIndexOnly._id).lean(),
        MongoDatasetCollection.findById(pausedParse._id).lean(),
        MongoDatasetCollection.findById(otherTeam._id).lean()
      ]);

    expect(ownedAfter?.training).toMatchObject({
      status: 'active',
      revision: 2,
      parse: { status: 'error', errorMsg }
    });
    expect(siblingAfter?.training).toMatchObject({
      status: 'active',
      revision: 2,
      parse: { status: 'error', errorMsg }
    });
    expect(existingAfter?.training).toMatchObject({
      revision: 3,
      parse: { status: 'error', errorMsg: 'Previous failure' }
    });
    expect(indexOnlyAfter?.training).toMatchObject({ status: 'active', revision: 1 });
    expect(indexOnlyAfter?.training?.parse).toBeUndefined();
    expect(pausedAfter?.training).toMatchObject({
      status: 'paused_unpaid',
      revision: 1,
      parse: { status: 'active' }
    });
    expect(otherAfter?.training).toMatchObject({
      status: 'active',
      revision: 1,
      parse: { status: 'active' }
    });
  });
});
