import handler, {
  type deleteTrainingDataBody,
  type deleteTrainingDataResponse
} from '@/pages/api/core/dataset/training/deleteTrainingData';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mockVectorDelete, resetVectorMocks } from '@test/mocks/common/vector';
import {
  findDatasetDataDocById,
  findOneDatasetDataDoc,
  insertDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { retryDocumentTrainingWork } from '@/service/core/dataset/training/documentActions';
import getErrorHandler from '@/pages/api/core/dataset/training/getTrainingError';
import { serviceEnv } from '@fastgpt/service/env';
import { getRootUser } from '@test/datas/users';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.unmock('@fastgpt/service/support/user/audit/util');

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

const activeRound = () => ({
  status: 'active' as const,
  usageId: String(new Types.ObjectId()),
  revision: 1
});

const getDatasetCollectionsRaw = () =>
  connectionMongo.connection.db!.collection('dataset_collections');

describe('delete training data test', () => {
  beforeEach(() => {
    resetVectorMocks();
    mockVectorDelete.mockResolvedValue(undefined);
  });
  afterEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  it('should delete training data', async () => {
    const { root, dataset, collection } = await createDatasetCollectionFixture();
    await getDatasetCollectionsRaw().updateOne(
      { _id: new Types.ObjectId(collection._id) },
      { $set: { training: activeRound() } }
    );
    const trainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });

    const res = await Call<
      deleteTrainingDataBody,
      Record<string, never>,
      deleteTrainingDataResponse
    >(handler, {
      auth: root,
      body: {
        collectionId: collection._id,
        dataId: String(trainingData._id)
      }
    });

    const deletedTrainingData = await findOneDatasetDataDoc({
      teamId: root.teamId,
      datasetId: dataset._id,
      _id: trainingData._id
    });

    expect(res.code).toBe(200);
    expect(deletedTrainingData).toBeNull();

    // 清理训练记录审计详细到集合，便于从日志反查到具体集合。
    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs({
          teamId: root.teamId,
          event: 'dataset.training.record.delete'
        });
        expect(logs).toHaveLength(1);
        expect(logs[0].resources).toEqual([
          {
            type: 'collection',
            id: String(collection._id),
            name: collection.name,
            datasetId: new Types.ObjectId(dataset._id),
            collectionType: collection.type
          }
        ]);
        expect(logs[0].metadata).toEqual(
          expect.objectContaining({
            datasetName: dataset.name,
            collectionName: collection.name
          })
        );
      },
      { timeout: 5000 }
    );
  });

  it('should ignore legacy datasetId and only delete data from the authorized collection', async () => {
    const root = await getRootUser();
    const [dataset, foreignDataset] = await Promise.all([
      injectRepo(DatasetRepoToken).create({
        data: {
          name: 'test',
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          vectorModel: 'test',
          agentModel: 'test'
        }
      }),
      injectRepo(DatasetRepoToken).create({
        data: {
          name: 'foreign',
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          vectorModel: 'test',
          agentModel: 'test'
        }
      })
    ]);
    const [collection, foreignCollection] = await injectRepo(DatasetCollectionRepoToken).createMany(
      {
        items: [
          {
            name: 'test',
            nameSortKey: buildDatasetCollectionNameSortKey('test'),
            type: DatasetCollectionTypeEnum.file,
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id)
          },
          {
            name: 'foreign',
            nameSortKey: buildDatasetCollectionNameSortKey('foreign'),
            type: DatasetCollectionTypeEnum.file,
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(foreignDataset._id)
          }
        ]
      }
    );
    const foreignTrainingData = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: foreignDataset._id,
      collectionId: foreignCollection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });

    const res = await Call<
      deleteTrainingDataBody,
      Record<string, never>,
      deleteTrainingDataResponse
    >(handler, {
      auth: root,
      body: {
        datasetId: foreignDataset._id,
        collectionId: collection._id,
        dataId: foreignTrainingData._id
      } as any
    });

    const existingTrainingData = await findDatasetDataDocById(foreignTrainingData._id);

    expect(res.code).toBe(200);
    expect(existingTrainingData).toBeTruthy();
  });

  it.each([
    { indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending, indexError: false },
    { indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning, indexError: true },
    { indexStatus: DatasetDataIndexStageEnum.rebuildSynonymRunning, indexError: false },
    { indexStatus: DatasetDataIndexStageEnum.rebuildSynonymRunning, indexError: true }
  ])(
    'deletes original data and indexes when deleting a rebuild task with data status $indexStatus (failed: $indexError)',
    async ({ indexStatus, indexError }) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
      const { root, dataset, collection } = await createDatasetCollectionFixture();
      const data = await insertDatasetDataDoc({
        teamId: root.teamId,
        tmbId: root.tmbId,
        datasetId: dataset._id,
        collectionId: collection._id,
        q: 'rebuild',
        indexStatus,
        indexError,
        indexes: [
          { type: DatasetDataIndexTypeEnum.default, text: 'saved index', dataId: 'old-vector' }
        ],
        synonymRebuildingVersion: 2
      });
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(collection._id) },
        { $set: { training: activeRound() } }
      );

      // 外部向量暂不可用时，已提交的业务删除依靠持久化任务重试。
      mockVectorDelete.mockRejectedValueOnce(new Error('vector cleanup failed'));
      const res = await Call(handler, {
        auth: root,
        body: { collectionId: collection._id, dataId: String(data._id) }
      });
      expect(res.code).toBe(200);
      expect(await findDatasetDataDocById(data._id)).toBeNull();
      expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({
        teamId: String(root.teamId),
        datasetId: String(collection.datasetId),
        collectionId: String(collection._id),
        idList: ['old-vector']
      });

      const tasks = connectionMongo.connection.collection('vector_tasks');
      expect(await tasks.findOne({ collectionId: String(collection._id) })).toMatchObject({
        type: 'deleting',
        vectorIds: ['old-vector']
      });
      // 重复删除同一个任务幂等，不再次清理向量。
      const repeated = await Call(handler, {
        auth: root,
        body: { collectionId: collection._id, dataId: String(data._id) }
      });
      expect(repeated.code).toBe(200);
      expect(await tasks.countDocuments({ collectionId: String(collection._id) })).toBe(1);
      expect(mockVectorDelete).toHaveBeenCalledTimes(1);
    }
  );
  it('keeps initial-training data as terminal error, settles the round, and blocks batch retry', async () => {
    const { root, dataset, collection } = await createDatasetCollectionFixture();
    const data = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'initial data',
      indexes: [],
      indexStatus: DatasetDataIndexStageEnum.index,
      indexError: true,
      indexErrorMsg: 'temporary failure',
      synonymRebuildingVersion: 2
    });
    const sibling = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'sibling data',
      indexes: [],
      indexStatus: DatasetDataIndexStageEnum.index
    });
    const round = activeRound();
    await getDatasetCollectionsRaw().updateOne(
      { _id: new Types.ObjectId(collection._id) },
      { $set: { training: { ...round, runId: 'first-run' } } }
    );
    const cancel = (dataId: string) =>
      Call(handler, { auth: root, body: { collectionId: collection._id, dataId } });

    expect(await cancel(String(data._id))).toMatchObject({ code: 200 });
    const cancelledData = await findDatasetDataDocById(data._id);
    expect(cancelledData).toMatchObject({
      q: 'initial data',
      indexStatus: DatasetDataIndexStatusEnum.error,
      indexErrorMsg: 'Training task deleted',
      synonymRebuildingVersion: 2
    });
    expect(cancelledData?.indexError).toBeUndefined();
    expect(mockVectorDelete).not.toHaveBeenCalled();

    // 仍有兄弟待处理分块时，本轮保持活跃并清除旧 runId。
    const withSibling = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id
    });
    expect(withSibling?.training).toMatchObject({ ...round, revision: 2 });
    expect(withSibling?.training).not.toHaveProperty('runId');

    // 已取消分块不再出现在训练错误列表，也不会被集合批量重试复活。
    const errorList = await Call(getErrorHandler, {
      auth: root,
      body: { collectionId: collection._id, pageNum: 1, pageSize: 20 }
    });
    expect(errorList.code).toBe(200);
    expect((errorList.data as any)?.list).toHaveLength(0);

    await retryDocumentTrainingWork({
      scope: {
        teamId: String(root.teamId),
        datasetId: String(dataset._id),
        collectionId: String(collection._id)
      }
    });
    expect(await findDatasetDataDocById(data._id)).toMatchObject({
      indexStatus: DatasetDataIndexStatusEnum.error,
      indexErrorMsg: 'Training task deleted'
    });

    // 另一轮 Worker 已领取同一文档中的其他分块，重复取消保持幂等且不干扰 runId。
    await getDatasetCollectionsRaw().updateOne(
      { _id: new Types.ObjectId(collection._id) },
      {
        $set: { 'training.runId': 'next-run', updateTime: new Date(0) },
        $inc: { 'training.revision': 1 }
      }
    );
    const beforeRepeat = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id
    });
    const writeAudit = vi.spyOn(auditUtil, 'addAuditLog');
    try {
      expect(await cancel(String(data._id))).toMatchObject({ code: 200 });
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
      ).toMatchObject({
        updateTime: beforeRepeat?.updateTime,
        training: {
          ...round,
          runId: 'next-run',
          revision: beforeRepeat?.training?.revision
        }
      });
      expect(writeAudit).not.toHaveBeenCalled();
    } finally {
      writeAudit.mockRestore();
    }

    // 取消最后一个待处理分块后，本轮训练状态关账清空。
    expect(await cancel(String(sibling._id))).toMatchObject({ code: 200 });
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id }))?.training
    ).toBeUndefined();
  });

  it('preserves audio/video chunks when cancelling a rebuild failure training record', async () => {
    const { root, dataset, collection } = await createDatasetCollectionFixture();
    await getDatasetCollectionsRaw().updateOne(
      { _id: new Types.ObjectId(collection._id) },
      { $set: { type: DatasetCollectionTypeEnum.video, training: activeRound() } }
    );
    const mediaChunk = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed,
      indexErrorMsg: 'vector rebuild failed'
    });

    const res = await Call<
      deleteTrainingDataBody,
      Record<string, never>,
      deleteTrainingDataResponse
    >(handler, {
      auth: root,
      body: {
        collectionId: collection._id,
        dataId: String(mediaChunk._id)
      }
    });

    expect(res.code).toBe(200);
    // 音视频分块禁止物理删除，即使在重建索引失败记录上取消也必须保留分块数据。
    const persisted = await findDatasetDataDocById(mediaChunk._id);
    expect(persisted).toMatchObject({
      indexStatus: DatasetDataIndexStatusEnum.error,
      indexErrorMsg: 'Training task deleted'
    });
  });
});
