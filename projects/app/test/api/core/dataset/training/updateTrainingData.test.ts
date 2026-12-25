import getQueue from '@/pages/api/core/dataset/training/getDatasetTrainingQueue';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { registerRebuild, runRebuild } from '@fastgpt/service/core/dataset/training/rebuild';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import handler from '@/pages/api/core/dataset/training/updateTrainingData';
import { reconcileDatasetTraining } from '@/service/core/dataset/training/documentWorker';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  PerResourceTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  clearDatasetDataCollection,
  findDatasetDataDocById,
  insertDatasetDataDoc,
  insertDatasetDataDocs,
  updateOneDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { countTeamAuditDocs, findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getFakeUsers, getUser } from '@test/datas/users';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { Call } from '@test/utils/request';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/support/user/audit/util');

const activeRound = () => ({
  status: 'active' as const,
  usageId: String(new Types.ObjectId()),
  revision: 1
});

const setCollectionTraining = (collectionId: string, training: ReturnType<typeof activeRound>) =>
  connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne({ _id: new Types.ObjectId(collectionId) }, { $set: { training } });

describe('updateTrainingData', () => {
  it.each([DatasetDataIndexStageEnum.index, DatasetDataIndexStageEnum.imageParse])(
    'edits a failed %s item and ignores a legacy request datasetId',
    async (indexStatus) => {
      const { root, collection, scope } = await createDatasetCollectionFixture();
      await setCollectionTraining(collection._id, activeRound());
      const data = await insertDatasetDataDoc({
        ...scope,
        q: 'original',
        indexStatus,
        indexError: true,
        indexErrorMsg: 'failed'
      });
      expect(
        await Call(handler, {
          auth: root,
          body: {
            dataId: data._id,
            datasetId: new Types.ObjectId(),
            q: 'edited',
            a: '',
            chunkIndex: 1
          }
        })
      ).toMatchObject({ code: 200 });
      const updated = await findDatasetDataDocById(data._id);
      expect(updated).toMatchObject({
        q: 'edited',
        a: '',
        chunkIndex: 1,
        indexStatus: DatasetDataIndexStageEnum.index
      });
      expect(updated).not.toHaveProperty('indexError');
      expect(updated).not.toHaveProperty('indexErrorMsg');
    }
  );

  it.each([
    DatasetDataIndexStageEnum.rebuildIndexRunning,
    DatasetDataIndexStageEnum.rebuildSynonymRunning
  ])('rejects text edits to %s and allows retry of the stored stage', async (indexStatus) => {
    const { root, collection, scope } = await createDatasetCollectionFixture();
    await setCollectionTraining(collection._id, activeRound());
    const data = await insertDatasetDataDoc({
      ...scope,
      q: 'original',
      indexStatus,
      indexError: true,
      indexErrorMsg: 'failed'
    });
    expect((await Call(handler, { auth: root, body: { dataId: data._id, a: '' } })).code).not.toBe(
      200
    );
    expect(await findDatasetDataDocById(data._id)).toMatchObject({ indexError: true });
    expect(await Call(handler, { auth: root, body: { dataId: data._id } })).toMatchObject({
      code: 200
    });
    const updated = await findDatasetDataDocById(data._id);
    expect(updated).toMatchObject({ indexStatus, q: 'original' });
    expect(updated).not.toHaveProperty('indexError');
  });

  it('retries historical rebuild failures from the corresponding pending stages', async () => {
    const { root, collection, scope } = await createDatasetCollectionFixture();
    await setCollectionTraining(collection._id, activeRound());
    const [embedding, synonym] = await insertDatasetDataDocs([
      { ...scope, indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed },
      { ...scope, indexStatus: DatasetDataIndexStatusEnum.rebuildSynonymFailed }
    ]);

    await reconcileDatasetTraining(scope.collectionId);
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))?.training
    ).toMatchObject({
      status: 'active'
    });
    expect(
      await Call(handler, { auth: root, body: { collectionId: scope.collectionId } })
    ).toMatchObject({ code: 200 });
    expect(await findDatasetDataDocById(embedding._id)).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    expect(await findDatasetDataDocById(synonym._id)).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending
    });
  });

  it.each(['collection', 'dataset'] as const)(
    'retries failed items only within the %s scope',
    async (target) => {
      const current = await createDatasetCollectionFixture();
      await setCollectionTraining(current.collection._id, activeRound());
      const [other] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: current.scope.teamId,
            tmbId: current.scope.tmbId,
            datasetId: current.scope.datasetId,
            name: 'other',
            nameSortKey: buildDatasetCollectionNameSortKey('other'),
            type: DatasetCollectionTypeEnum.file,
            training: activeRound()
          }
        ]
      });
      const foreign = await createDatasetCollectionFixture();
      const failed = {
        q: 'failed',
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'failed'
      };
      const [own, sibling, outside] = await insertDatasetDataDocs([
        { ...current.scope, ...failed },
        { ...current.scope, collectionId: other._id, ...failed },
        { ...foreign.scope, ...failed }
      ]);
      const body =
        target === 'collection'
          ? { collectionId: current.scope.collectionId }
          : { datasetId: current.scope.datasetId };
      expect(await Call(handler, { auth: current.root, body })).toMatchObject({ code: 200 });
      expect(await findDatasetDataDocById(own._id)).not.toHaveProperty('indexError');
      expect((await findDatasetDataDocById(sibling._id))?.indexError).toBe(
        target === 'collection' ? true : undefined
      );
      expect(await findDatasetDataDocById(outside._id)).toMatchObject({
        indexError: true
      });
    }
  );

  it('checks the dataset team for progress and retries before the first batch, even for a cross-team admin', async () => {
    const owner = await getUser('rebuild-owner');
    const admin = { ...(await getUser('rebuild-admin')), isRoot: true };
    const { scope } = await createDatasetCollectionFixture({ user: owner });
    const { teamId, tmbId, datasetId, collectionId } = scope;
    const task = await runInTransaction(
      (tx) =>
        registerRebuild({
          scope: { teamId, datasetId },
          target: {
            kind: 'embedding',
            tmbId,
            vectorModelId: String(new Types.ObjectId()),
            disableImageIndex: false
          },
          tx
        }),
      { repos: [DatasetRepoToken] }
    );

    const audit = vi.spyOn(auditUtil, 'addAuditLog');
    const enqueue = vi.spyOn(datasetTrainingMQService, 'enqueueBatch');
    try {
      for (const auth of [owner, admin]) {
        const status = await Call(getQueue, { auth, query: { datasetId } });
        expect
          .soft(status.data)
          .toMatchObject({ hasTrainingTask: true, rebuild: { affectedDataCount: 0 } });
        for (const body of [{ datasetId }, { collectionId }]) {
          const response = await Call(handler, { auth, body });
          expect.soft(response.error).toMatchObject({ statusCode: 409 });
        }
      }
      expect(enqueue).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();

      await runRebuild({ scope: { teamId, datasetId }, task });
      expect(await Call(handler, { auth: admin, body: { datasetId } })).toMatchObject({
        code: 200
      });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ teamId, tmbId: admin.tmbId }));
    } finally {
      enqueue.mockRestore();
      audit.mockRestore();
    }
  });

  it('writes a single-task audit on item retry and one audit per batch retry request', async () => {
    const { root, dataset, collection, scope } = await createDatasetCollectionFixture();

    // 批量重试只按请求参数记录日志，不再统计实际命中条数；空队列也一样留一条发起记录。
    expect((await Call(handler, { auth: root, body: { datasetId: dataset._id } })).code).toBe(200);
    await vi.waitFor(
      async () => {
        expect(
          await countTeamAuditDocs({
            teamId: root.teamId,
            event: 'dataset.training.retry'
          })
        ).toBe(1);
      },
      { timeout: 5000 }
    );

    await setCollectionTraining(collection._id, activeRound());
    const task = await insertDatasetDataDoc({
      ...scope,
      indexStatus: DatasetDataIndexStageEnum.index,
      q: 'failed chunk',
      indexError: true,
      indexErrorMsg: 'failed'
    });
    const response = await Call(handler, { auth: root, body: { dataId: task._id } });
    expect(response.code).toBe(200);

    // 单条重试单独一条事件，且带上所属集合，便于定位到分块所在集合。
    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs({
          teamId: root.teamId,
          event: 'dataset.training.task.retry'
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

  it('does not let request datasetId bypass the item collection authorization', async () => {
    const current = await createDatasetCollectionFixture({ user: await getUser('normal-user') });
    const foreign = await createDatasetCollectionFixture({ user: await getUser('foreign-user') });
    const task = await insertDatasetDataDoc({
      ...foreign.scope,
      indexStatus: DatasetDataIndexStageEnum.index,
      q: 'original',
      a: 'original'
    });
    const response = await Call(handler, {
      auth: current.root,
      body: {
        datasetId: current.dataset._id,
        dataId: task._id,
        q: 'changed',
        a: 'changed'
      }
    });
    expect(response.code).not.toBe(200);
    expect(await findDatasetDataDocById(task._id)).toMatchObject({
      q: 'original',
      a: 'original'
    });
  });

  it.each(['missing', 'team', 'dataset'] as const)(
    'rejects a %s task boundary without updating the task',
    async (boundary) => {
      const { root, scope } = await createDatasetCollectionFixture();
      const task = await insertDatasetDataDoc({
        ...scope,
        indexStatus: DatasetDataIndexStageEnum.index,
        q: 'original'
      });
      if (boundary === 'missing') await clearDatasetDataCollection({ _id: task._id });
      else
        await updateOneDatasetDataDoc(
          { _id: task._id },
          { $set: { [boundary === 'team' ? 'teamId' : 'datasetId']: new Types.ObjectId() } }
        );
      const response = await Call(handler, {
        auth: root,
        body: { dataId: task._id, q: 'changed' }
      });
      expect(response.code).not.toBe(200);
      if (boundary !== 'missing')
        expect((await findDatasetDataDocById(task._id))?.q).toBe('original');
    }
  );

  it('scopes dataset-level batch retry to collections with write permission', async () => {
    const {
      owner,
      members: [writer]
    } = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Collection write permissions',
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const datasetId = String(dataset._id);
    const scope = { teamId: owner.teamId, tmbId: owner.tmbId, datasetId };
    const [restricted, writable] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: ['Restricted', 'Writable'].map((name) => ({
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        datasetId,
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name),
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: false,
        training: {
          status: 'active',
          usageId: String(new Types.ObjectId()),
          revision: 1
        }
      }))
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: owner.teamId,
        resourceId: dataset._id,
        tmbId: writer.tmbId,
        permission: WritePermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: owner.teamId,
        resourceId: restricted._id,
        tmbId: writer.tmbId,
        permission: ReadPermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: owner.teamId,
        resourceId: writable._id,
        tmbId: writer.tmbId,
        permission: WritePermissionVal
      }
    ]);
    const [restrictedData, writableData] = await insertDatasetDataDocs([
      {
        ...scope,
        collectionId: restricted._id,
        q: 'Restricted chunk',
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'Restricted error'
      },
      {
        ...scope,
        collectionId: writable._id,
        q: 'Writable chunk',
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'Writable error'
      }
    ]);

    const response = await Call(handler, {
      auth: writer,
      body: { datasetId }
    });
    expect(response.code).toBe(200);
    expect(await findDatasetDataDocById(restrictedData._id)).toMatchObject({
      indexError: true,
      indexErrorMsg: 'Restricted error'
    });
    expect((await findDatasetDataDocById(writableData._id))?.indexError).toBeUndefined();
  });

  it.each([DatasetCollectionTypeEnum.audio, DatasetCollectionTypeEnum.video])(
    'rejects single-item edit/retry on %s collections without mutating chunk while allowing collection-level batch retry',
    async (collectionType) => {
      const { root, dataset } = await createDatasetCollectionFixture();
      const [mediaCollection] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(dataset._id),
            name: `media.${collectionType === DatasetCollectionTypeEnum.audio ? 'mp3' : 'mp4'}`,
            nameSortKey: buildDatasetCollectionNameSortKey(`media-${collectionType}`),
            type: collectionType,
            training: activeRound()
          }
        ]
      });
      const scope = {
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(dataset._id),
        collectionId: String(mediaCollection._id)
      };
      const failedChunk = await insertDatasetDataDoc({
        ...scope,
        q: '[00:10 - 00:30] 原始标题\n原始正文',
        chunkIndex: 2,
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'Embedding timeout'
      });

      const singleEditRes = await Call(handler, {
        auth: root,
        body: {
          collectionId: scope.collectionId,
          dataId: String(failedChunk._id),
          q: '篡改后的无时间轴正文',
          chunkIndex: 99
        }
      });
      expect(singleEditRes.code).not.toBe(200);
      expect(singleEditRes.error).toBe(CommonErrEnum.invalidParams);

      const singleRetryRes = await Call(handler, {
        auth: root,
        body: {
          collectionId: scope.collectionId,
          dataId: String(failedChunk._id)
        }
      });
      expect(singleRetryRes.code).not.toBe(200);
      expect(singleRetryRes.error).toBe(CommonErrEnum.invalidParams);

      expect(await findDatasetDataDocById(failedChunk._id)).toMatchObject({
        q: '[00:10 - 00:30] 原始标题\n原始正文',
        chunkIndex: 2,
        indexError: true,
        indexErrorMsg: 'Embedding timeout'
      });

      const batchRetryRes = await Call(handler, {
        auth: root,
        body: {
          collectionId: scope.collectionId
        }
      });
      expect(batchRetryRes.code).toBe(200);
      expect((await findDatasetDataDocById(failedChunk._id))?.indexError).toBeUndefined();
    }
  );
});
