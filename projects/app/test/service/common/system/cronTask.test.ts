import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkInvalidDatasetData } from '@/service/common/system/cronTask';
import * as dalContainer from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import * as vectorController from '@fastgpt/service/common/vectorDB/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as parseProgress from '@fastgpt/service/core/dataset/training/mongo/progress';
import { hasDatasetTrainingTask } from '@fastgpt/service/core/dataset/training/orchestration';
import { getFakeUsers } from '@test/datas/users';
import { countDatasetDataDocs, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

describe('checkInvalidDatasetData single-transaction cleanup', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(parseProgress, 'cleanupDatasetParseChunksByScope').mockResolvedValue({
      deletedCount: 0,
      hasMore: false
    });
    vi.spyOn(parseProgress, 'cleanupOrphanDatasetParseChunks').mockResolvedValue({
      deletedCount: 0,
      protectedRuns: 0
    });
    // 阻断提交后向量物理删任务，确保已提交的 vector_tasks Outbox 行留在库中供断言。
    vi.spyOn(vectorController, 'deleteScopedVectors').mockRejectedValue(
      new Error('vector store paused in test')
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createScope = async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'cron-invalid-data-dataset' }
    });
    const datasetId = String(dataset._id);
    const [aliveCollection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'alive-collection',
          nameSortKey: buildDatasetCollectionNameSortKey('alive-collection'),
          type: DatasetCollectionTypeEnum.virtual
        }
      ]
    });
    return {
      teamId,
      tmbId,
      datasetId,
      aliveCollectionId: String(aliveCollection._id)
    };
  };

  it('cleans orphan chunks, QA records, and vector tasks atomically while preserving other collections', async () => {
    const { teamId, tmbId, datasetId, aliveCollectionId } = await createScope();
    // 预先创建 vector_tasks 集合，避免首笔事务隐式建集合与 Mongoose 索引初始化碰撞触发瞬态 WriteConflict。
    await connectionMongo.connection.createCollection('vector_tasks').catch(() => undefined);
    const orphanColId = createEntityId();
    const otherWindowOrphanColId = createEntityId();
    const windowStart = new Date('2026-06-01T00:00:00.000Z');
    const inWindowTime = new Date('2026-06-01T02:00:00.000Z');
    const outsideWindowTime = new Date('2026-05-01T00:00:00.000Z');
    const windowEnd = new Date('2026-06-01T06:00:00.000Z');

    const totalChunks = 1001;
    const expectedVectorIds = Array.from({ length: totalChunks }, (_, idx) => `orphan-vec-${idx}`);
    await insertDatasetDataDocs(
      expectedVectorIds.map((vecId, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColId,
        q: `orphan-${idx}`,
        chunkIndex: idx,
        updateTime: inWindowTime,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: vecId, text: `vec-${idx}` }]
      }))
    );
    await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: aliveCollectionId,
        q: 'alive-chunk',
        chunkIndex: 0,
        updateTime: inWindowTime,
        indexes: [
          { type: DatasetDataIndexTypeEnum.default, dataId: 'alive-vec-0', text: 'alive-0' }
        ]
      },
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: otherWindowOrphanColId,
        q: 'outside-window-orphan',
        chunkIndex: 0,
        updateTime: outsideWindowTime,
        indexes: [
          { type: DatasetDataIndexTypeEnum.default, dataId: 'outside-vec-0', text: 'outside-0' }
        ]
      }
    ]);
    await injectRepo(DatasetQaTrainingRepoToken).createMany({
      items: Array.from({ length: 501 }, (_, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColId,
        q: `qa-${idx}`,
        chunkIndex: idx
      }))
    });

    const cleanupSpy = vi.mocked(parseProgress.cleanupDatasetParseChunksByScope);
    await checkInvalidDatasetData(windowStart, windowEnd);

    expect(await countDatasetDataDocs({ collectionId: orphanColId })).toBe(0);
    expect(await countDatasetDataDocs({ collectionId: aliveCollectionId })).toBe(1);
    expect(await countDatasetDataDocs({ collectionId: otherWindowOrphanColId })).toBe(1);
    expect(
      await injectRepo(DatasetQaTrainingRepoToken).count({
        teamId,
        datasetId,
        collectionId: orphanColId
      })
    ).toBe(0);
    expect(cleanupSpy).toHaveBeenCalledExactlyOnceWith({
      teamId,
      datasetId,
      collectionId: orphanColId
    });

    const vectorTasks = await connectionMongo.connection
      .collection('vector_tasks')
      .find({
        teamId,
        datasetId,
        collectionId: orphanColId
      })
      .toArray();
    const committedVecIds = vectorTasks.flatMap(
      (doc) => (doc.vectorIds as string[] | undefined) ?? []
    );
    expect(committedVecIds).toHaveLength(totalChunks);
    expect(new Set(committedVecIds)).toEqual(new Set(expectedVectorIds));
  });

  it('rolls back the entire cleanup transaction on failure and succeeds on rerun', async () => {
    const { teamId, tmbId, datasetId } = await createScope();
    await connectionMongo.connection.createCollection('vector_tasks').catch(() => undefined);
    const orphanColId = createEntityId();
    const windowStart = new Date('2026-06-05T00:00:00.000Z');
    const inWindowTime = new Date('2026-06-05T02:00:00.000Z');
    const windowEnd = new Date('2026-06-05T06:00:00.000Z');

    const totalChunks = 3;
    const expectedVectorIds = Array.from({ length: totalChunks }, (_, idx) => `atomic-vec-${idx}`);
    await insertDatasetDataDocs(
      expectedVectorIds.map((vecId, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColId,
        q: `atomic-${idx}`,
        chunkIndex: idx,
        updateTime: inWindowTime,
        indexes: [{ type: DatasetDataIndexTypeEnum.default, dataId: vecId, text: `v-${idx}` }]
      }))
    );
    await injectRepo(DatasetQaTrainingRepoToken).createMany({
      items: Array.from({ length: 2 }, (_, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColId,
        q: `atomic-qa-${idx}`,
        chunkIndex: idx
      }))
    });

    const origInjectRepo = dalContainer.injectRepo;
    let failedOnce = false;
    const injectSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
      token: typeof DatasetDataRepoToken
    ) => {
      const repo = origInjectRepo(token);
      if (token !== DatasetDataRepoToken) return repo;
      return new Proxy(repo, {
        get(target, prop, receiver) {
          if (prop === 'deleteByScope') {
            return async (args: Parameters<typeof target.deleteByScope>[0]) => {
              const deleted = await target.deleteByScope(args);
              if (!failedOnce) {
                failedOnce = true;
                throw new Error('injected cleanup failure');
              }
              return deleted;
            };
          }
          return Reflect.get(target, prop, receiver);
        }
      });
    }) as typeof dalContainer.injectRepo);

    const cleanupSpy = vi.mocked(parseProgress.cleanupDatasetParseChunksByScope);
    await checkInvalidDatasetData(windowStart, windowEnd);
    injectSpy.mockRestore();

    expect(failedOnce).toBe(true);
    expect(await countDatasetDataDocs({ collectionId: orphanColId })).toBe(totalChunks);
    expect(
      await injectRepo(DatasetQaTrainingRepoToken).count({
        teamId,
        datasetId,
        collectionId: orphanColId
      })
    ).toBe(2);
    expect(
      await connectionMongo.connection
        .collection('vector_tasks')
        .countDocuments({ teamId, datasetId, collectionId: orphanColId })
    ).toBe(0);
    expect(await hasDatasetTrainingTask({ teamId, datasetId })).toBe(true);
    expect(cleanupSpy).not.toHaveBeenCalled();

    // Rerun succeeds and clears everything atomically.
    await checkInvalidDatasetData(windowStart, windowEnd);
    expect(await countDatasetDataDocs({ collectionId: orphanColId })).toBe(0);
    expect(
      await injectRepo(DatasetQaTrainingRepoToken).count({
        teamId,
        datasetId,
        collectionId: orphanColId
      })
    ).toBe(0);
    expect(await hasDatasetTrainingTask({ teamId, datasetId })).toBe(false);
    expect(cleanupSpy).toHaveBeenCalledExactlyOnceWith({
      teamId,
      datasetId,
      collectionId: orphanColId
    });
  });

  it('cleans same-millisecond orphan windows across multiple collections while preserving alive collections', async () => {
    const { teamId, tmbId, datasetId, aliveCollectionId } = await createScope();
    await connectionMongo.connection.createCollection('vector_tasks').catch(() => undefined);
    const orphanColA = createEntityId();
    const orphanColB = createEntityId();
    const windowStart = new Date('2026-06-15T00:00:00.000Z');
    const windowEnd = new Date('2026-06-15T04:00:00.000Z');
    const sameMsTime = new Date('2026-06-15T02:00:00.123Z');

    // 同毫秒 1,001 条分块跨两个孤儿集合，另有存活集合分块必须保留。
    await insertDatasetDataDocs([
      ...Array.from({ length: 1000 }, (_, idx) => ({
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColA,
        q: `same-ms-a-${idx}`,
        chunkIndex: idx,
        updateTime: sameMsTime,
        indexes: []
      })),
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: orphanColB,
        q: 'same-ms-b-0',
        chunkIndex: 0,
        updateTime: sameMsTime,
        indexes: []
      },
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: aliveCollectionId,
        q: 'same-ms-alive',
        chunkIndex: 0,
        updateTime: sameMsTime,
        indexes: []
      }
    ]);

    const cleanupSpy = vi.mocked(parseProgress.cleanupDatasetParseChunksByScope);

    await checkInvalidDatasetData(windowStart, windowEnd);

    expect(await countDatasetDataDocs({ collectionId: orphanColA })).toBe(0);
    expect(await countDatasetDataDocs({ collectionId: orphanColB })).toBe(0);
    expect(await countDatasetDataDocs({ collectionId: aliveCollectionId })).toBe(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(2);
    expect(cleanupSpy).toHaveBeenCalledWith({ teamId, datasetId, collectionId: orphanColA });
    expect(cleanupSpy).toHaveBeenCalledWith({ teamId, datasetId, collectionId: orphanColB });
  });
});
