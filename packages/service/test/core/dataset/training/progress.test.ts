import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  CreateDatasetCollectionWriteInput,
  DatasetCollectionRepository
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { pauseTeamDatasetTrainingRuns } from '@fastgpt/service/core/dataset/training/runtime';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { clearDatasetDataCollection, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const { datasetCollectionRepoOverrides, actualInjectRepo } = vi.hoisted(() => ({
  datasetCollectionRepoOverrides: {} as Partial<DatasetCollectionRepository>,
  actualInjectRepo: {
    current: undefined as typeof import('@fastgpt/dal/db/container').injectRepo | undefined
  }
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  actualInjectRepo.current = actual.injectRepo;
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: datasetCollectionRepoOverrides
  });
});

afterEach(() => {
  resetDalRepoOverrides(datasetCollectionRepoOverrides);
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
      clearDatasetDataCollection(),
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
    datasetCollectionRepoOverrides.pauseTeamActiveParseTrainingRuns = vi
      .fn<DatasetCollectionRepository['pauseTeamActiveParseTrainingRuns']>()
      .mockImplementationOnce(async (params) => {
        // 事务提交前，外部主库读无法观测到 owned 已暂停，恢复入口不能提前插入改回 active。
        const externalDoc = await connectionMongo.connection
          .db!.collection('dataset_collections')
          .findOne({ _id: new Types.ObjectId(owned._id) }, { readPreference: 'primary' });
        observedDuringTx.push(externalDoc?.training?.status);
        return actualInjectRepo.current!(
          DatasetCollectionRepoToken
        ).pauseTeamActiveParseTrainingRuns(params);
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
    } finally {
      resetDalRepoOverrides(datasetCollectionRepoOverrides);
    }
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
});
