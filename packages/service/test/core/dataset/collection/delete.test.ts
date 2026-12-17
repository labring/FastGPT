import { afterEach, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  hasDatasetTrainingTask,
  hasBlockingDatasetTrainingTask
} from '@fastgpt/service/core/dataset/training/orchestration';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  cleanupDeletedCollections,
  delCollection
} from '@fastgpt/service/core/dataset/collection/controller';
import { recoverCollectionDeleteJobs } from '@fastgpt/service/core/dataset/collection/delete';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { mockVectorDelete } from '@test/mocks/common/vector';
import { countDatasetDataDocs, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('@fastgpt/dal/redis/bullmq', async (original) => ({
  ...(await original<typeof import('@fastgpt/dal/redis/bullmq')>()),
  collectionDeleteMQService: { addJob: enqueue }
}));

const overrides = vi.hoisted((): Partial<DatasetDataRepository> => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createDalRepoContainerMock } = await import('@fastgpt/service/test/utils/dalRepoMock');
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createDalRepoContainerMock({ actual, tokenName: 'DatasetDataRepository', overrides });
});
afterEach(() => {
  resetDalRepoOverrides(overrides);
  enqueue.mockReset();
});

it('commits the deletion and revokes training atomically, then recovers a missed enqueue', async () => {
  const { scope, collection } = await createDatasetCollectionFixture();
  const { teamId, datasetId, collectionId } = scope;
  const repo = injectRepo(DatasetCollectionRepoToken);
  const raw = connectionMongo.connection.collection('dataset_collections');
  const runId = createEntityId();
  const externalFileId = 'remote-file';
  const filter = { _id: new Types.ObjectId(collectionId) };
  await raw.updateOne(filter, {
    $set: {
      externalFileId,
      training: { status: 'active', runId, usageId: createEntityId(), revision: 1 }
    }
  });
  enqueue.mockRejectedValueOnce(new Error('queue offline'));
  const mark = (tx: DbSession) =>
    delCollection({ collections: [collection], tx, delImg: true, delFile: true });
  await expect(
    runInTransaction(async (tx) => {
      await mark(tx);
      throw new Error('rollback');
    })
  ).rejects.toThrow('rollback');
  expect(enqueue).not.toHaveBeenCalled();
  expect(await repo.existsOwnedTrainingRun({ collectionId, runId })).toBe(true);

  await runInTransaction(mark);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith({ teamId, datasetId });
  expect(await repo.findById({ id: collectionId })).toBeNull();
  expect(await repo.lockTrainingRun({ collectionId, runId })).toBe(false);
  expect(await repo.findIdByExternalFileId({ datasetId, externalFileId })).toBeNull();
  expect(await repo.listForbidIdsByDatasets({ teamId, datasetIds: [datasetId] })).toEqual([
    collectionId
  ]);
  expect(await raw.findOne(filter)).toMatchObject({ deleteTime: expect.any(Date), forbid: true });
  const [replacement] = await repo.createMany({
    items: [
      {
        teamId,
        datasetId,
        tmbId: scope.tmbId,
        name: 'new',
        nameSortKey: 'new',
        type: collection.type,
        externalFileId
      }
    ]
  });
  await recoverCollectionDeleteJobs(() => {});
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenLastCalledWith({ teamId, datasetId });
  await cleanupDeletedCollections({ teamId, datasetId });
  expect(await raw.findOne(filter)).toBeNull();
  expect(await repo.findIdByExternalFileId({ datasetId, externalFileId })).toBe(replacement._id);
  await recoverCollectionDeleteJobs(() => {});
  expect(enqueue).toHaveBeenCalledTimes(2);
});

it('rolls back only the failed page and resumes without losing vectors or skipping unindexed chunks', async () => {
  const { scope, collection } = await createDatasetCollectionFixture();
  const { teamId, datasetId, collectionId } = scope;
  const data = injectRepo(DatasetDataRepoToken);
  const qa = injectRepo(DatasetQaTrainingRepoToken);
  const errors = injectRepo(DatasetTrainingErrorRepoToken);
  const rows = Array.from({ length: 502 }, (_, i) => ({
    ...scope,
    chunkIndex: i,
    q: 'text',
    indexes: i === 0 ? [] : [{ dataId: String(i) }]
  }));
  await insertDatasetDataDocs(rows);
  await qa.createMany({
    items: rows.map(({ chunkIndex }) => ({ ...scope, chunkIndex, status: 'error' }))
  });
  expect(await errors.hasErrors(scope)).toBe(true);
  await runInTransaction((tx) =>
    delCollection({ collections: [collection], delImg: true, delFile: true, tx })
  );
  expect(await errors.hasErrors(scope)).toBe(false);
  await cleanupDeletedCollections({ teamId: createEntityId(), datasetId });
  expect(await countDatasetDataDocs({ collectionId })).toBe(502);

  mockVectorDelete.mockClear();
  const remove = data.deleteBatch.bind(data);
  // 按尾页注入故障，驱动自动重试首批事务时也不改变测试时序。
  overrides.deleteBatch = async (page) => {
    const count = await remove(page);
    if (page.ids.length === 2) throw new Error('interrupted');
    return count;
  };
  await expect(cleanupDeletedCollections({ teamId, datasetId })).rejects.toThrow('interrupted');
  expect(await countDatasetDataDocs({ collectionId })).toBe(2);
  expect(
    await injectRepo(DatasetCollectionRepoToken).listDeletingIds({ teamId, datasetId })
  ).toEqual([collectionId]);
  expect(mockVectorDelete).toHaveBeenCalledTimes(1);
  resetDalRepoOverrides(overrides);
  await cleanupDeletedCollections({ teamId, datasetId });
  await cleanupDeletedCollections({ teamId, datasetId });
  expect(await countDatasetDataDocs({ collectionId })).toBe(0);
  expect(await qa.exists({ teamId, datasetId, collectionId })).toBe(false);
  expect(
    await injectRepo(DatasetCollectionRepoToken).listDeletingIds({ teamId, datasetId })
  ).toEqual([]);
  const removed = mockVectorDelete.mock.calls.flatMap(([call]) => call.idList);
  expect(removed.sort()).toEqual(
    rows.flatMap(({ indexes }) => indexes.map(({ dataId }) => dataId)).sort()
  );
});

it.each(['qa', 'chunk'])(
  'ignores pending deletion for %s training checks in the marking transaction',
  async (kind) => {
    const { scope, collection } = await createDatasetCollectionFixture();
    if (kind === 'qa') {
      await injectRepo(DatasetQaTrainingRepoToken).createMany({
        items: [{ ...scope, chunkIndex: 0, status: 'error' }]
      });
    } else {
      await insertDatasetDataDocs([
        {
          ...scope,
          q: 'text',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index,
          indexError: true
        }
      ]);
    }
    expect(await hasDatasetTrainingTask(scope)).toBe(true);
    expect(await hasBlockingDatasetTrainingTask(scope)).toBe(true);
    await runInTransaction(async (tx) => {
      await delCollection({ collections: [collection], delImg: true, delFile: true, tx });
      expect(await hasDatasetTrainingTask(scope, tx)).toBe(false);
      expect(await hasBlockingDatasetTrainingTask(scope, tx)).toBe(false);
    });
  }
);

it('leaves malformed collections marked without blocking healthy siblings or dropping bad chunks', async () => {
  const { scope, collection } = await createDatasetCollectionFixture();
  const { teamId, datasetId, tmbId } = scope;
  const repo = injectRepo(DatasetCollectionRepoToken);
  const [badChunk, healthy] = await repo.createMany({
    items: ['bad-chunk', 'healthy'].map((name) => ({
      teamId,
      datasetId,
      tmbId,
      type: collection.type,
      name,
      nameSortKey: name
    }))
  });
  await connectionMongo.connection
    .collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(collection._id) },
      { $set: { chunkImagePrefixId: 'invalid' } }
    );
  await insertDatasetDataDocs(
    [badChunk, healthy].map(({ _id }) => ({
      ...scope,
      collectionId: _id,
      q: 'chunk',
      chunkIndex: 0
    }))
  );
  await connectionMongo.connection
    .collection('dataset_datas')
    .updateOne({ collectionId: new Types.ObjectId(badChunk._id) }, { $set: { imageId: 42 } });
  await runInTransaction((tx) =>
    delCollection({ collections: [collection, badChunk, healthy], delImg: true, delFile: true, tx })
  );
  await cleanupDeletedCollections({ teamId, datasetId });
  expect((await repo.listDeletingIds({ teamId, datasetId })).sort()).toEqual(
    [collection._id, badChunk._id].sort()
  );
  expect(await countDatasetDataDocs({ collectionId: badChunk._id })).toBe(1);
  expect(await countDatasetDataDocs({ collectionId: healthy._id })).toBe(0);
});
