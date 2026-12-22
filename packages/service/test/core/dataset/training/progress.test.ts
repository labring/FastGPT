import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetTrainingPauseRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo';
import type { DatasetTrainingPauseRepository } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  CreateDatasetCollectionWriteInput,
  DatasetCollectionRepository
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { lockDatasetTrainingCommit } from '@fastgpt/service/core/dataset/training/mongo/progress';
import { ensureDatasetCollectionTraining } from '@fastgpt/service/core/dataset/training/orchestration';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import {
  pauseTeamDatasetTrainingRuns,
  recoverDatasetTrainingPauses,
  resumeUnpaidDatasetTraining
} from '@fastgpt/service/core/dataset/training/runtime';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { clearDatasetDataCollection, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const { datasetCollectionRepoOverrides, pauseRepoOverrides, actualInjectRepo } = vi.hoisted(() => ({
  datasetCollectionRepoOverrides: {} as Partial<DatasetCollectionRepository>,
  pauseRepoOverrides: {} as Partial<DatasetTrainingPauseRepository>,
  actualInjectRepo: {
    current: undefined as typeof import('@fastgpt/dal/db/container').injectRepo | undefined
  }
}));

const teamLimitMocks = vi.hoisted(() => ({
  checkTeamAIPoints: vi.fn(),
  checkDatasetIndexLimit: vi.fn()
}));

vi.mock(import('@fastgpt/service/support/permission/teamLimit'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    checkTeamAIPoints: teamLimitMocks.checkTeamAIPoints,
    checkDatasetIndexLimit: teamLimitMocks.checkDatasetIndexLimit
  };
});

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  actualInjectRepo.current = actual.injectRepo;
  const collectionMock = createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: datasetCollectionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: collectionMock,
    tokenName: 'DatasetTrainingPauseRepository',
    overrides: pauseRepoOverrides
  });
});

afterEach(() => {
  resetDalRepoOverrides(datasetCollectionRepoOverrides);
  resetDalRepoOverrides(pauseRepoOverrides);
  teamLimitMocks.checkTeamAIPoints.mockReset();
  teamLimitMocks.checkDatasetIndexLimit.mockReset();
});

const teamA = new Types.ObjectId('65f000000000000000000201');
const teamB = new Types.ObjectId('65f000000000000000000202');
const tmbId = new Types.ObjectId('65f000000000000000000203');
const datasetA = new Types.ObjectId('65f000000000000000000204');
const datasetB = new Types.ObjectId('65f000000000000000000205');

const createCollection = async ({
  teamId = teamA,
  datasetId = teamId === teamA ? datasetA : datasetB,
  name,
  training
}: {
  teamId?: Types.ObjectId;
  datasetId?: Types.ObjectId;
  name: string;
  training?: CreateDatasetCollectionWriteInput['training'];
}) => {
  const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId: String(teamId),
        tmbId: String(tmbId),
        datasetId: String(datasetId),
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name),
        type: DatasetCollectionTypeEnum.file,
        ...(training !== undefined ? { training } : {})
      }
    ]
  });
  return created;
};

describe('team-level dataset training progress locks', () => {
  beforeEach(async () => {
    await Promise.all([
      connectionMongo.connection.db!.collection('dataset_collections').deleteMany({}),
      connectionMongo.connection.db!.collection('datasets').deleteMany({}),
      connectionMongo.connection.db!.collection('dataset_training_pauses').deleteMany({}),
      clearDatasetDataCollection(),
      datasetQaTrainingService.deleteMany({ teamId: String(teamA) }),
      datasetQaTrainingService.deleteMany({ teamId: String(teamB) })
    ]);
    await Promise.all([
      injectRepo(DatasetRepoToken).create({
        data: {
          _id: String(datasetA),
          teamId: String(teamA),
          tmbId: String(tmbId),
          name: 'dataset-a',
          type: DatasetTypeEnum.dataset
        }
      }),
      injectRepo(DatasetRepoToken).create({
        data: {
          _id: String(datasetB),
          teamId: String(teamB),
          tmbId: String(tmbId),
          name: 'dataset-b',
          type: DatasetTypeEnum.dataset
        }
      })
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
        insertDatasetDataDocs([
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
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: siblingActiveParse._id }))
          ?.training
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

      const collectionRepo = injectRepo(DatasetCollectionRepoToken);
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
        collectionRepo.findById({ id: owned._id }),
        collectionRepo.findById({ id: siblingActiveParse._id }),
        collectionRepo.findById({ id: siblingActiveQa._id }),
        collectionRepo.findById({ id: siblingActiveIndex._id }),
        collectionRepo.findById({ id: failedParseOnly._id }),
        collectionRepo.findById({ id: failedQaOnly._id }),
        collectionRepo.findById({ id: failedIndexOnly._id }),
        collectionRepo.findById({ id: alreadyPaused._id }),
        collectionRepo.findById({ id: otherTeam._id })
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
    const observedDatasetPauseDuringTx: Array<unknown> = [];
    datasetCollectionRepoOverrides.pauseOwnedTrainingRun = vi
      .fn<DatasetCollectionRepository['pauseOwnedTrainingRun']>()
      .mockImplementationOnce(async (params) => {
        // 事务提交前，外部主库读无法观测到 owned 已暂停，暂停决定也未对外可见。
        const externalDoc = await connectionMongo.connection
          .db!.collection('dataset_collections')
          .findOne({ _id: new Types.ObjectId(owned._id) }, { readPreference: 'primary' });
        observedDuringTx.push(externalDoc?.training?.status);
        const externalPause = await connectionMongo.connection
          .db!.collection('dataset_training_pauses')
          .findOne({ _id: new Types.ObjectId(teamA) }, { readPreference: 'primary' });
        observedDatasetPauseDuringTx.push(externalPause?.status);
        return actualInjectRepo.current!(DatasetCollectionRepoToken).pauseOwnedTrainingRun(params);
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
      expect(observedDatasetPauseDuringTx).toEqual([undefined]);
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: owned._id }))?.training
      ).toMatchObject({
        status: 'paused_capacity',
        revision: 2
      });
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: sibling._id }))?.training
      ).toMatchObject({
        status: 'paused_capacity',
        revision: 2
      });
      expect(
        await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
          teamId: String(teamA)
        })
      ).toBeUndefined();
    } finally {
      resetDalRepoOverrides(datasetCollectionRepoOverrides);
    }
  });

  it('persists the pause decision on interruption, blocks old worker commits and resumes via recovery', async () => {
    const [owned, siblingParse, siblingQa, failedOnly] = await Promise.all([
      createCollection({
        name: 'owned-interrupted',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'sibling-parse-interrupted',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'sibling-qa-interrupted',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1
        }
      }),
      createCollection({
        name: 'failed-only-interrupted',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1
        }
      })
    ]);
    await datasetQaTrainingService.createMany({
      items: [
        {
          teamId: String(teamA),
          tmbId: String(tmbId),
          datasetId: String(datasetA),
          collectionId: String(siblingQa._id),
          q: 'Runnable QA source',
          status: 'active'
        }
      ]
    });

    datasetCollectionRepoOverrides.pauseTeamTrainingCollections = vi
      .fn<DatasetCollectionRepository['pauseTeamTrainingCollections']>()
      .mockRejectedValueOnce(new Error('pause batch interrupted'))
      .mockImplementation((params) =>
        actualInjectRepo.current!(DatasetCollectionRepoToken).pauseTeamTrainingCollections(params)
      );

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        status: 'paused_unpaid'
      })
    ).toBe(true);

    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toEqual({
      status: 'paused_unpaid',
      pausedAt: expect.any(Date),
      version: 1
    });
    expect((await collectionRepo.findById({ id: owned._id }))?.training?.status).toBe(
      'paused_unpaid'
    );
    expect((await collectionRepo.findById({ id: siblingParse._id }))?.training?.status).toBe(
      'active'
    );
    // 决定已持久化：提交前守卫拒绝旧 Worker 继续提交。
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(false);

    await recoverDatasetTrainingPauses();

    expect((await collectionRepo.findById({ id: siblingParse._id }))?.training?.status).toBe(
      'paused_unpaid'
    );
    expect((await collectionRepo.findById({ id: siblingQa._id }))?.training?.status).toBe(
      'paused_unpaid'
    );
    expect((await collectionRepo.findById({ id: failedOnly._id }))?.training?.status).toBe(
      'active'
    );
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(true);
  });

  it('pauses active-parse siblings in-place and paginates remaining active collections by _id cursor', async () => {
    const [owned, parseSibling, col1, col2, col3] = await Promise.all([
      createCollection({
        name: 'owned-parse',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'parse-sibling',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'page-1',
        training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 }
      }),
      createCollection({
        name: 'page-2',
        training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 }
      }),
      createCollection({
        name: 'page-3',
        training: { status: 'active', usageId: String(new Types.ObjectId()), revision: 1 }
      })
    ]);

    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const page1 = await collectionRepo.listActiveTeamTrainingPage({
      teamId: String(teamA),
      limit: 2
    });
    const page2 = await collectionRepo.listActiveTeamTrainingPage({
      teamId: String(teamA),
      afterId: page1.nextCursor,
      limit: 2
    });
    const page3 = await collectionRepo.listActiveTeamTrainingPage({
      teamId: String(teamA),
      afterId: page2.nextCursor,
      limit: 2
    });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBe(page1.items[page1.items.length - 1]?.collectionId);
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBe(page2.items[page2.items.length - 1]?.collectionId);
    expect(page3.items).toHaveLength(1);
    expect(page3.nextCursor).toBeUndefined();
    expect(
      [...page1.items, ...page2.items, ...page3.items]
        .map(({ collectionId }) => collectionId)
        .sort()
    ).toEqual([owned._id, parseSibling._id, col1._id, col2._id, col3._id].map(String).sort());

    // 删除无解析工作的 3 个集合，验证待解析兄弟集合直接原地暂停、不会进入分页拉取。
    await injectRepo(DatasetCollectionRepoToken).deleteByIds({
      collectionIds: [col1._id, col2._id, col3._id]
    });
    const listPageSpy = vi.fn<DatasetCollectionRepository['listActiveTeamTrainingPage']>((params) =>
      actualInjectRepo.current!(DatasetCollectionRepoToken).listActiveTeamTrainingPage(params)
    );
    datasetCollectionRepoOverrides.listActiveTeamTrainingPage = listPageSpy;
    try {
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(owned._id), runId: 'run-1' },
          status: 'paused_capacity'
        })
      ).toBe(true);
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: parseSibling._id }))?.training
      ).toMatchObject({ status: 'paused_capacity' });
      // 第一页返回空数组即终止，未拉回任何待解析文档。
      expect(listPageSpy).toHaveBeenCalledTimes(1);
    } finally {
      resetDalRepoOverrides(datasetCollectionRepoOverrides);
    }
  });

  it('aborts legacy paused collections when a new pause version appears during quota check', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const newerPausedAt = new Date('2026-12-22T01:00:00.000Z');
    const pausedDoc = await createCollection({
      name: 'legacy-resume-aborted-by-new-pause',
      training: {
        status: 'paused_unpaid',
        pausedAt,
        usageId,
        revision: 1,
        parse: { status: 'active' }
      }
    });
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    // 旧数据仅集合带暂停状态，无团队暂停决定行；恢复入口需先物化 version=0 门禁行再核额。
    expect(await pauseRepo.findTeamTrainingPauseState({ teamId: String(teamA) })).toBeUndefined();
    teamLimitMocks.checkTeamAIPoints.mockImplementation(async () => {
      expect(
        await pauseRepo.setTeamTrainingPause({
          teamId: String(teamA),
          status: 'paused_unpaid',
          pausedAt: newerPausedAt
        })
      ).toEqual({ status: 'paused_unpaid', pausedAt: newerPausedAt, version: 1 });
    });
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: pausedDoc._id }))?.training
      ).toMatchObject({
        status: 'paused_unpaid',
        pausedAt,
        revision: 1,
        parse: { status: 'active' }
      });
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(teamA) })).toEqual({
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 1
      });
      expect(await pauseRepo.findTeamTrainingPauseState({ teamId: String(teamA) })).toMatchObject({
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 1
      });
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('clears a persisted team pause decision on resume only after the quota check passes', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const [pausedDoc, activeSibling] = await Promise.all([
      createCollection({
        name: 'paused-resume',
        training: { status: 'paused_unpaid', pausedAt, usageId, revision: 1 }
      }),
      createCollection({
        name: 'active-sibling-resume',
        training: { status: 'active', usageId, revision: 1 }
      })
    ]);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    const decision = await injectRepo(DatasetTrainingPauseRepoToken).setTeamTrainingPause({
      teamId: String(teamA),
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });

    teamLimitMocks.checkTeamAIPoints.mockRejectedValueOnce(TeamErrEnum.aiPointsNotEnough);
    expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toEqual(['paused_unpaid']);
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toEqual(decision);
    expect((await collectionRepo.findById({ id: pausedDoc._id }))?.training?.status).toBe(
      'paused_unpaid'
    );
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(false);

    teamLimitMocks.checkTeamAIPoints.mockResolvedValueOnce(undefined);
    expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
    expect((await collectionRepo.findById({ id: pausedDoc._id }))?.training).toMatchObject({
      status: 'active',
      revision: 2,
      usageId
    });
    expect((await collectionRepo.findById({ id: activeSibling._id }))?.training).toMatchObject({
      status: 'active',
      revision: 1
    });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(true);
  });

  it('continues resuming paused collections when drain clears the old decision during quota check', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const pausedDoc = await createCollection({
      name: 'resume-after-drain-clear',
      training: {
        status: 'paused_unpaid',
        pausedAt,
        usageId,
        revision: 1,
        parse: { status: 'active' }
      }
    });
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    const decision = await pauseRepo.setTeamTrainingPause({
      teamId: String(teamA),
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    teamLimitMocks.checkTeamAIPoints.mockImplementation(async () => {
      // 模拟额度校验期间分页暂停已完成并按身份清除旧决定。
      expect(
        await pauseRepo.clearTrainingPause({
          teamId: String(teamA),
          status: 'paused_unpaid',
          pausedAt,
          version: 1
        })
      ).toBe(true);
    });
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: pausedDoc._id }))?.training
      ).toMatchObject({
        status: 'active',
        revision: 2,
        usageId,
        parse: { status: 'active' }
      });
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(teamA) })).toBeUndefined();
      expect(enqueueSpy).toHaveBeenCalledWith([String(pausedDoc._id)]);
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('aborts resuming collections when a newer pause decision replaces the old one during quota check', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const newerPausedAt = new Date('2026-12-22T01:00:00.000Z');
    const pausedDoc = await createCollection({
      name: 'resume-aborted-by-new-pause',
      training: {
        status: 'paused_unpaid',
        pausedAt,
        usageId,
        revision: 1,
        parse: { status: 'active' }
      }
    });
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    const oldDecision = await pauseRepo.setTeamTrainingPause({
      teamId: String(teamA),
      status: 'paused_unpaid',
      pausedAt
    });
    expect(oldDecision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    teamLimitMocks.checkTeamAIPoints.mockImplementation(async () => {
      const newerDecision = await pauseRepo.setTeamTrainingPause({
        teamId: String(teamA),
        status: 'paused_unpaid',
        pausedAt: newerPausedAt
      });
      expect(newerDecision).toEqual({
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 2
      });
    });
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: pausedDoc._id }))?.training
      ).toMatchObject({
        status: 'paused_unpaid',
        pausedAt,
        revision: 1,
        parse: { status: 'active' }
      });
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(teamA) })).toEqual({
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 2
      });
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('aborts resuming collections when a newer decision is drained and cleared during quota check', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const [firstPaused, triggeredActive] = await Promise.all([
      createCollection({
        name: 'resume-aborted-by-drained-v2',
        training: {
          status: 'paused_unpaid',
          pausedAt,
          usageId,
          revision: 1,
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'resume-aborted-v2-trigger',
        training: {
          status: 'active',
          usageId,
          revision: 1,
          runId: 'run-2',
          parse: { status: 'active' }
        }
      })
    ]);
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    expect(
      await pauseRepo.setTeamTrainingPause({
        teamId: String(teamA),
        status: 'paused_unpaid',
        pausedAt
      })
    ).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    teamLimitMocks.checkTeamAIPoints.mockImplementation(async () => {
      // 核额期间另一文档发起 v2 并完成分页清理：团队行保留 version=2 但 status/pausedAt 已清空。
      expect(
        await pauseTeamDatasetTrainingRuns({
          teamId: String(teamA),
          run: { collectionId: String(triggeredActive._id), runId: 'run-2' },
          status: 'paused_unpaid'
        })
      ).toBe(true);
    });
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      const collectionRepo = injectRepo(DatasetCollectionRepoToken);
      expect((await collectionRepo.findById({ id: firstPaused._id }))?.training).toMatchObject({
        status: 'paused_unpaid',
        pausedAt,
        revision: 1,
        parse: { status: 'active' }
      });
      expect((await collectionRepo.findById({ id: triggeredActive._id }))?.training).toMatchObject({
        status: 'paused_unpaid',
        revision: 2,
        parse: { status: 'active' }
      });
      expect(await pauseRepo.findTeamTrainingPauseState({ teamId: String(teamA) })).toMatchObject({
        version: 2
      });
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(teamA) })).toBeUndefined();
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('stops resuming paused collections when a new decision appears after old clear and before scan', async () => {
    const usageId = String(new Types.ObjectId());
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const [firstPaused, triggeredActive] = await Promise.all([
      createCollection({
        name: 'resume-aborted-by-v2-scan',
        training: {
          status: 'paused_unpaid',
          pausedAt,
          usageId,
          revision: 1,
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'resume-aborted-v2-scan-trigger',
        training: {
          status: 'active',
          usageId,
          revision: 1,
          runId: 'run-2',
          parse: { status: 'active' }
        }
      })
    ]);
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    expect(
      await pauseRepo.setTeamTrainingPause({
        teamId: String(teamA),
        status: 'paused_unpaid',
        pausedAt
      })
    ).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);
    datasetCollectionRepoOverrides.iteratePausedTrainingForResume = (params) => {
      return (async function* () {
        // 旧恢复已按 v1 完成清除，扫描前 v2 登记并完成分页清理：版本变为 2。
        expect(
          await pauseTeamDatasetTrainingRuns({
            teamId: String(teamA),
            run: { collectionId: String(triggeredActive._id), runId: 'run-2' },
            status: 'paused_unpaid'
          })
        ).toBe(true);
        yield* actualInjectRepo.current!(DatasetCollectionRepoToken).iteratePausedTrainingForResume(
          params
        );
      })();
    };

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      const collectionRepo = injectRepo(DatasetCollectionRepoToken);
      expect((await collectionRepo.findById({ id: firstPaused._id }))?.training).toMatchObject({
        status: 'paused_unpaid',
        pausedAt,
        revision: 1,
        parse: { status: 'active' }
      });
      expect((await collectionRepo.findById({ id: triggeredActive._id }))?.training).toMatchObject({
        status: 'paused_unpaid',
        revision: 2,
        parse: { status: 'active' }
      });
      expect(await pauseRepo.findTeamTrainingPauseState({ teamId: String(teamA) })).toMatchObject({
        version: 2
      });
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
      resetDalRepoOverrides(datasetCollectionRepoOverrides);
    }
  });

  it('rolls back pause decision and ownership CAS when the team has no active dataset', async () => {
    const usageId = String(new Types.ObjectId());
    const [owned] = await Promise.all([
      createCollection({
        name: 'orphan-owned',
        training: {
          status: 'active',
          usageId,
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      })
    ]);
    const datasetRepo = injectRepo(DatasetRepoToken);
    await datasetRepo.markDeleted({ teamId: String(teamA), datasetIds: [String(datasetA)] });

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        status: 'paused_unpaid'
      })
    ).toBe(false);
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: owned._id }))?.training
    ).toMatchObject({ status: 'active', runId: 'run-1', revision: 1 });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
  });

  it('stops pausing remaining collections when the persisted decision changed before a page commit', async () => {
    const [owned, sibling] = await Promise.all([
      createCollection({
        name: 'decision-owner',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'decision-sibling',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      })
    ]);
    datasetCollectionRepoOverrides.listActiveTeamTrainingPage = vi
      .fn<DatasetCollectionRepository['listActiveTeamTrainingPage']>()
      .mockImplementationOnce(async (params) => {
        const page = await actualInjectRepo.current!(
          DatasetCollectionRepoToken
        ).listActiveTeamTrainingPage(params);
        const current = await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
          teamId: String(teamA)
        });
        if (current) {
          await injectRepo(DatasetTrainingPauseRepoToken).clearTrainingPause({
            teamId: String(teamA),
            status: current.status,
            pausedAt: current.pausedAt,
            version: current.version
          });
        }
        return page;
      });

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        status: 'paused_unpaid'
      })
    ).toBe(true);
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: owned._id }))?.training?.status
    ).toBe('paused_unpaid');
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: sibling._id }))?.training?.status
    ).toBe('active');
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
  });

  it('does not pause sibling datasets when the triggering dataset is already marked deleted', async () => {
    const datasetC = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(teamA),
        tmbId: String(tmbId),
        name: 'dataset-c',
        type: DatasetTypeEnum.dataset
      }
    });
    const [owned, otherActive] = await Promise.all([
      createCollection({
        name: 'deleted-source-owned',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        datasetId: new Types.ObjectId(datasetC._id),
        name: 'other-active',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      })
    ]);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    await datasetRepo.markDeleted({ teamId: String(teamA), datasetIds: [String(datasetA)] });

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        status: 'paused_unpaid'
      })
    ).toBe(false);
    expect((await collectionRepo.findById({ id: owned._id }))?.training).toMatchObject({
      status: 'active',
      runId: 'run-1',
      revision: 1
    });
    expect((await collectionRepo.findById({ id: otherActive._id }))?.training).toMatchObject({
      status: 'active',
      parse: { status: 'active' },
      revision: 1
    });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
  });

  it('rolls back a drain page when resume interleaves after the page transaction reads the old decision', async () => {
    const [owned, sibling] = await Promise.all([
      createCollection({
        name: 'interleave-owned',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          runId: 'run-1',
          parse: { status: 'active' }
        }
      }),
      createCollection({
        name: 'interleave-sibling',
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1,
          parse: { status: 'active' }
        }
      })
    ]);
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    let interleaved = false;
    pauseRepoOverrides.findTeamTrainingPause = vi
      .fn<DatasetTrainingPauseRepository['findTeamTrainingPause']>()
      .mockImplementation(async (params) => {
        const current = await actualInjectRepo.current!(
          DatasetTrainingPauseRepoToken
        ).findTeamTrainingPause(params);
        if (params.tx && !interleaved) {
          interleaved = true;
          await resumeUnpaidDatasetTraining({ teamId: String(teamA) });
        }
        return current;
      });

    expect(
      await pauseTeamDatasetTrainingRuns({
        teamId: String(teamA),
        run: { collectionId: String(owned._id), runId: 'run-1' },
        status: 'paused_unpaid'
      })
    ).toBe(true);
    expect(interleaved).toBe(true);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    expect((await collectionRepo.findById({ id: owned._id }))?.training?.status).toBe('active');
    expect((await collectionRepo.findById({ id: sibling._id }))?.training).toMatchObject({
      status: 'active',
      revision: 1
    });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toBeUndefined();
  });

  it('keeps a newer team pause decision when force resuming a single paused collection', async () => {
    const usageId = createEntityId();
    const oldPausedAt = new Date('2026-12-22T02:00:00.000Z');
    const newerPausedAt = new Date('2026-12-22T03:00:00.000Z');
    await injectRepo(UsageRepoToken).create({
      data: {
        _id: usageId,
        teamId: String(teamA),
        tmbId: String(tmbId),
        source: UsageSourceEnum.training,
        appName: 'retrain',
        totalPoints: 0
      }
    });
    const paused = await createCollection({
      name: 'force-resume-keeps-pause',
      training: {
        status: 'paused_unpaid',
        pausedAt: oldPausedAt,
        usageId,
        revision: 1
      }
    });
    const newerDecision = await injectRepo(DatasetTrainingPauseRepoToken).setTeamTrainingPause({
      teamId: String(teamA),
      status: 'paused_unpaid',
      pausedAt: newerPausedAt
    });
    expect(newerDecision).toEqual({ status: 'paused_unpaid', pausedAt: newerPausedAt, version: 1 });

    await ensureDatasetCollectionTraining({
      teamId: String(teamA),
      tmbId: String(tmbId),
      datasetId: String(datasetA),
      collectionId: String(paused._id),
      vectorModelId: createEntityId(),
      forceResume: true
    });

    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: paused._id }))?.training
    ).toMatchObject({ status: 'active', usageId });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toEqual(newerDecision);
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(false);
  });

  it('keeps the current team pause decision and paused collection when admission sees it during quota check', async () => {
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T02:00:00.000Z');
    await injectRepo(UsageRepoToken).create({
      data: {
        _id: usageId,
        teamId: String(teamA),
        tmbId: String(tmbId),
        source: UsageSourceEnum.training,
        appName: 'quota-confirmed-resume',
        totalPoints: 0
      }
    });
    const paused = await createCollection({
      name: 'quota-confirmed-resume',
      training: { status: 'paused_unpaid', pausedAt, usageId, revision: 1 }
    });
    const decision = await injectRepo(DatasetTrainingPauseRepoToken).setTeamTrainingPause({
      teamId: String(teamA),
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });

    await ensureDatasetCollectionTraining({
      teamId: String(teamA),
      tmbId: String(tmbId),
      datasetId: String(datasetA),
      collectionId: String(paused._id),
      vectorModelId: createEntityId(),
      teamPoints: { totalPoints: 100, usedPoints: 0 }
    });

    // 单文档准入不得凭入口外读余额解除团队决定或恢复暂停集合，恢复仅由团队级版本化入口收口。
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: paused._id }))?.training
    ).toMatchObject({
      status: 'paused_unpaid',
      pausedAt,
      usageId,
      revision: 2
    });
    expect(
      await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({
        teamId: String(teamA)
      })
    ).toEqual(decision);
    expect(
      await lockDatasetTrainingCommit({
        teamId: String(teamA),
        datasetId: String(datasetA)
      })
    ).toBe(false);
  });

  it('does not recreate a gate row when team deletion completes between paused-status read and resume scan', async () => {
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T02:00:00.000Z');
    const paused = await createCollection({
      name: 'legacy-deleted-team-resume',
      training: {
        status: 'paused_unpaid',
        pausedAt,
        usageId,
        revision: 1,
        parse: { status: 'active' }
      }
    });
    const collectionRepo = actualInjectRepo.current!(DatasetCollectionRepoToken);
    const readPausedStatuses = collectionRepo.distinctPausedTrainingStatuses.bind(collectionRepo);
    datasetCollectionRepoOverrides.distinctPausedTrainingStatuses = async (params) => {
      const statuses = await readPausedStatuses(params);
      // 首次读取仍看到旧暂停集合；在读状态与首次建行/扫描之间完成团队注销。
      await Promise.all([
        connectionMongo.connection.db!.collection('dataset_collections').deleteMany({
          teamId: teamA
        }),
        connectionMongo.connection.db!.collection('datasets').deleteMany({ _id: datasetA }),
        connectionMongo.connection.db!.collection('dataset_training_pauses').deleteMany({
          _id: teamA
        }),
        connectionMongo.connection.db!.collection('teams').deleteMany({ _id: teamA })
      ]);
      return statuses;
    };
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(
        await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
          teamId: teamA
        })
      ).toBe(0);
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(teamA) })).toBe(0);
      expect(
        await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPauseState({
          teamId: String(teamA)
        })
      ).toBeUndefined();
      expect(
        await connectionMongo.connection.db!.collection('dataset_training_pauses').countDocuments({
          _id: teamA
        })
      ).toBe(0);
      expect(enqueueSpy).not.toHaveBeenCalled();
      // 集合已随注销清空，恢复入口不得以旧文档/旧状态重建门禁行。
      expect(String(paused._id)).toBeTruthy();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('rolls back a newly materialized gate row when a stale paused page matches no collections', async () => {
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T02:00:00.000Z');
    const paused = await createCollection({
      name: 'legacy-rollback-gate-resume',
      training: {
        status: 'paused_unpaid',
        pausedAt,
        usageId,
        revision: 1,
        parse: { status: 'active' }
      }
    });
    datasetCollectionRepoOverrides.iteratePausedTrainingForResume = async function* () {
      await Promise.all([
        connectionMongo.connection.db!.collection('dataset_collections').deleteMany({
          teamId: teamA
        }),
        connectionMongo.connection.db!.collection('datasets').deleteMany({ _id: datasetA })
      ]);
      yield {
        _id: String(paused._id),
        datasetId: String(datasetA),
        training: { status: 'paused_unpaid', pausedAt }
      };
    } as DatasetCollectionRepository['iteratePausedTrainingForResume'];
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(
        await injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPauseState({
          teamId: String(teamA)
        })
      ).toBeUndefined();
      expect(
        await connectionMongo.connection.db!.collection('dataset_training_pauses').countDocuments({
          _id: teamA
        })
      ).toBe(0);
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  const seedPausedCollections = async (count: number, pausedAt: Date) => {
    const usageId = createEntityId();
    const docs = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: Array.from({ length: count }, (_, index) => ({
        teamId: String(teamA),
        tmbId: String(tmbId),
        datasetId: String(datasetA),
        name: `bulk-paused-${index}`,
        nameSortKey: buildDatasetCollectionNameSortKey(`bulk-paused-${index}`),
        type: DatasetCollectionTypeEnum.file,
        training: {
          status: 'paused_unpaid' as const,
          pausedAt,
          usageId,
          revision: 1,
          parse: { status: 'active' as const }
        }
      }))
    });
    return docs.map((doc) => String(doc._id));
  };

  const getCollectionTrainingStatus = async () => {
    const docs = await connectionMongo.connection
      .db!.collection('dataset_collections')
      .find({ teamId: teamA }, { projection: { _id: 1, 'training.status': 1 } })
      .toArray();
    return new Map(
      docs.map((doc) => [String(doc._id), doc.training?.status as string | undefined])
    );
  };

  it('delivers resumed pages immediately so a second-page failure leaves a healthy retry tail', async () => {
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const ids = await seedPausedCollections(520, pausedAt);
    let resumeCalls = 0;
    datasetCollectionRepoOverrides.resumePausedTrainingCas = vi
      .fn<DatasetCollectionRepository['resumePausedTrainingCas']>()
      .mockImplementation((params) => {
        resumeCalls += 1;
        if (resumeCalls > 500) {
          return Promise.reject(new Error('second page failed'));
        }
        return actualInjectRepo.current!(DatasetCollectionRepoToken).resumePausedTrainingCas(
          params
        );
      });
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const enqueueSpy = vi.spyOn(datasetTrainingMQService, 'enqueueBatch').mockResolvedValue([]);

    try {
      await expect(resumeUnpaidDatasetTraining({ teamId: String(teamA) })).rejects.toThrow(
        'second page failed'
      );

      const firstStatuses = await getCollectionTrainingStatus();
      const firstActive = ids.filter((id) => firstStatuses.get(id) === 'active');
      const firstPaused = ids.filter((id) => firstStatuses.get(id) === 'paused_unpaid');
      expect(firstActive).toHaveLength(500);
      expect(firstPaused).toHaveLength(20);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect([...enqueueSpy.mock.calls[0]![0]].sort()).toEqual([...firstActive].sort());

      delete datasetCollectionRepoOverrides.resumePausedTrainingCas;
      enqueueSpy.mockClear();
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();

      const retryStatuses = await getCollectionTrainingStatus();
      expect(ids.every((id) => retryStatuses.get(id) === 'active')).toBe(true);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect([...enqueueSpy.mock.calls[0]![0]].sort()).toEqual([...firstPaused].sort());
    } finally {
      enqueueSpy.mockRestore();
    }
  }, 30_000);

  it('enqueues each resumed page before a later page version change aborts the scan', async () => {
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');
    const newerPausedAt = new Date('2026-12-22T01:00:00.000Z');
    const ids = await seedPausedCollections(520, pausedAt);
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    expect(
      await pauseRepo.setTeamTrainingPause({
        teamId: String(teamA),
        status: 'paused_unpaid',
        pausedAt
      })
    ).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    teamLimitMocks.checkTeamAIPoints.mockResolvedValue(undefined);
    const enqueuedPages: string[][] = [];
    const enqueueSpy = vi
      .spyOn(datasetTrainingMQService, 'enqueueBatch')
      .mockImplementationOnce(async (collectionIds: string[]) => {
        enqueuedPages.push([...collectionIds]);
        expect(
          await pauseRepo.setTeamTrainingPause({
            teamId: String(teamA),
            status: 'paused_unpaid',
            pausedAt: newerPausedAt
          })
        ).toEqual({ status: 'paused_unpaid', pausedAt: newerPausedAt, version: 2 });
        return [];
      })
      .mockResolvedValue([]);

    try {
      expect(await resumeUnpaidDatasetTraining({ teamId: String(teamA) })).toBeUndefined();
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueuedPages).toHaveLength(1);
      expect(enqueuedPages[0]).toHaveLength(500);

      const statuses = await getCollectionTrainingStatus();
      const activeIds = ids.filter((id) => statuses.get(id) === 'active');
      const pausedIds = ids.filter((id) => statuses.get(id) === 'paused_unpaid');
      expect(activeIds).toHaveLength(500);
      expect(pausedIds).toHaveLength(20);
      expect([...enqueuedPages[0]!].sort()).toEqual([...activeIds].sort());
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(teamA) })).toEqual({
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 2
      });
    } finally {
      enqueueSpy.mockRestore();
    }
  }, 30_000);
});
