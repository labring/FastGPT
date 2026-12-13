import detailHandler from '@/pages/api/core/dataset/collection/detail';
import trainingDetailHandler from '@/pages/api/core/dataset/collection/trainingDetail';
import deleteTrainingDataHandler from '@/pages/api/core/dataset/training/deleteTrainingData';
import getTrainingErrorHandler from '@/pages/api/core/dataset/training/getTrainingError';
import rebuildHandler from '@/pages/api/core/dataset/training/rebuildEmbedding';
import deleteDatasetHandler from '@/pages/api/core/dataset/delete';
import retryTrainingHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { RedisBullMQRuntime } from '@fastgpt/dal/redis/bullmq/runtime';
import {
  datasetTrainingMQService,
  type DatasetTrainingJobData
} from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import type { Processor } from '@fastgpt/dal/redis/bullmq/types';
import { getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import {
  countDatasetDataDocs,
  findDatasetDataDocById,
  findOneDatasetDataDoc,
  insertDatasetDataDoc,
  insertDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { processVectorTasks } from '@fastgpt/service/core/dataset/vectorTask/service';
import { mockVectorDelete, mockVectorInsert, mockListVectorIds } from '@test/mocks/common/vector';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { beforeEach, expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.unmock(import('@fastgpt/service/core/ai/model/catalog/service'));
vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>()),
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('@fastgpt/service/core/dataset/delete', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/delete')>()),
  addDatasetDeleteJob: vi.fn().mockResolvedValue(undefined)
}));

const createRebuildContext = async () => {
  const fixture = await createDatasetCollectionFixture();
  const { collection, root, scope } = fixture;
  const { llm, embedding } = getModelTestDefaults();
  if (!llm || !embedding) throw new Error('Default test models are not initialized');
  const nextModel = {
    ...embedding,
    modelId: '507f1f77bcf86cd799439052',
    model: 'next-document-embedding',
    name: 'next-document-embedding'
  };
  addModelTestModel(nextModel);
  await injectRepo(DatasetRepoToken).updateEmbeddingModel({
    teamId: scope.teamId,
    datasetId: scope.datasetId,
    vectorModelId: embedding.modelId
  });
  await injectRepo(DatasetRepoToken).updateConfigById({
    id: scope.datasetId,
    data: { agentModelId: llm.modelId }
  });
  const indexed = await insertDatasetDataDoc({
    ...scope,
    q: 'This document already has a searchable chunk.',
    indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'Saved index', dataId: 'old-vector' }],
    indexStatus: DatasetDataIndexStatusEnum.indexed
  });
  const rebuild = () =>
    Call(rebuildHandler, {
      auth: root,
      body: { datasetId: scope.datasetId, vectorModelId: nextModel.modelId }
    });
  const detail = () => Call(detailHandler, { auth: root, query: { id: String(collection._id) } });
  return { ...fixture, indexed, nextModel, rebuild, detail };
};

it('switches the model and reports rebuild work without writing a legacy rebuild task', async () => {
  const { detail, nextModel, rebuild, scope } = await createRebuildContext();
  expect(await rebuild()).toMatchObject({ code: 200 });
  expect(await injectRepo(DatasetRepoToken).findById({ id: scope.datasetId })).toMatchObject({
    vectorModelId: nextModel.modelId
  });
  expect(await detail()).toMatchObject({
    code: 200,
    data: {
      activeTrainingAmount: 1,
      slowestTrainingMode: TrainingModeEnum.rebuildIndex,
      slowestTrainingStatus: CollectionTrainingStatusEnum.running
    }
  });
  expect(await countLegacyDatasetTrainingDocs({ collectionId: scope.collectionId })).toBe(0);
});

it('keeps one bill with complete usage items when QA is appended during a rebuild', async () => {
  const { rebuild, root, scope, nextModel } = await createRebuildContext();
  expect(await rebuild()).toMatchObject({ code: 200 });
  const usageId = (
    await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
  )?.training?.usageId;
  expect(usageId).toEqual(expect.any(String));
  const initialItems = await injectRepo(UsageItemRepoToken).listByUsageIds({
    teamId: scope.teamId,
    usageIds: [usageId!]
  });
  expect(initialItems).toContainEqual(
    expect.objectContaining({
      itemType: UsageItemTypeEnum.training_vector,
      modelId: nextModel.modelId
    })
  );

  const results = await Promise.all(
    ['First source', 'Second source'].map((q) =>
      Call(pushHandler, {
        auth: root,
        body: {
          collectionId: scope.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.qa,
          data: [{ q }]
        }
      })
    )
  );
  expect(results).toEqual([
    expect.objectContaining({ code: 200, data: { insertLen: 1, dataIds: [] } }),
    expect.objectContaining({ code: 200, data: { insertLen: 1, dataIds: [] } })
  ]);
  expect(
    await connectionMongo.connection.db
      ?.collection('usages')
      .countDocuments({ teamId: new Types.ObjectId(scope.teamId) })
  ).toBe(1);
  expect(
    await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
  ).toMatchObject({
    training: { usageId }
  });
  const updatedItems = await injectRepo(UsageItemRepoToken).listByUsageIds({
    teamId: scope.teamId,
    usageIds: [usageId!]
  });
  expect(
    updatedItems.filter((item) => item.itemType === UsageItemTypeEnum.training_qa)
  ).toMatchObject([{ amount: 0, modelId: getModelTestDefaults().llm?.modelId }]);
});

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

beforeEach(() => {
  mockGetVectors.mockReset();
  mockVectorInsert.mockReset();
  mockVectorDelete.mockReset();
  mockListVectorIds.mockReset().mockResolvedValue([]);
});

// 旧 Worker 失去执行权后，先核对登记及生效引用，再让过期任务精确回收迟到的行。
async function recoverLateVector(
  scope: { teamId: string; datasetId: string; collectionId: string },
  late: string,
  retained: string
) {
  const tasks = connectionMongo.connection.collection('vector_tasks');
  const { teamId, datasetId, collectionId } = scope;
  const target = { teamId, datasetId, collectionId };
  const registration = await vi.waitFor(
    async () => {
      const row = await tasks.findOne({ ...target, type: 'writing', writeCompleted: true });
      expect(row).toBeTruthy();
      return row!;
    },
    { timeout: 5000 }
  );
  expect(registration).not.toHaveProperty('vectorIds');
  expect(mockVectorDelete).not.toHaveBeenCalledWith({ ...target, idList: [late] });
  await tasks.updateOne({ _id: registration._id }, { $set: { expiredTime: new Date(0) } });
  mockListVectorIds.mockResolvedValueOnce([retained, late]).mockResolvedValueOnce([]);
  await processVectorTasks();
  expect(mockVectorDelete).toHaveBeenCalledWith({ ...target, idList: [late] });
  expect(mockVectorDelete.mock.calls.flatMap(([call]) => call.idList)).not.toContain(retained);
  expect(await tasks.countDocuments(target)).toBe(0);
}

it.skipIf(!redisUrl)('does not replay an ambiguous vector insert during training', async () => {
  const redis = await openTrainingQueue(redisUrl);
  try {
    const { indexed, rebuild, scope } = await createRebuildContext();
    mockGetVectors.mockImplementation(async ({ inputs }) =>
      createMockVectorsResponse(inputs.map(({ input }) => input))
    );
    mockVectorInsert.mockRejectedValueOnce(new Error('lost insert response'));
    expect(await rebuild()).toMatchObject({ code: 200 });
    await initDatasetTrainingWorker();
    await vi.waitFor(
      async () => {
        const data = await findDatasetDataDocById(indexed._id);
        expect(data).toMatchObject({ indexError: true, indexes: [{ dataId: 'old-vector' }] });
      },
      { timeout: 6000 }
    );
    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    expect(mockVectorInsert).toHaveBeenCalledTimes(1);
    expect(mockVectorDelete).not.toHaveBeenCalled();
    const tasks = await connectionMongo.connection
      .collection('vector_tasks')
      .find({ collectionId: scope.collectionId })
      .toArray();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].type).toBe('writing');
    expect(tasks[0]).not.toHaveProperty('writeCompleted');
  } finally {
    await redis.close();
  }
});

it.skipIf(!redisUrl)(
  'resumes a stalled rebuild under a new run and preserves committed chunks',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const redisRuntime = getRedisRuntime();
    const firstRuntime = new RedisBullMQRuntime({
      redisRuntime,
      hookName: 'first-training-worker'
    });
    const secondRuntime = new RedisBullMQRuntime({
      redisRuntime,
      hookName: 'second-training-worker'
    });
    const releaseStalled = Promise.withResolvers<void>();
    const releaseRecovery = Promise.withResolvers<void>();
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentChunkMaxProcess;
    performance.documentChunkMaxProcess = 1;
    let processJob: Processor<DatasetTrainingJobData> | undefined;
    const queue = datasetTrainingMQService.getQueue();
    const registerFirst = vi
      .spyOn(datasetTrainingMQService, 'getWorker')
      .mockImplementation((processor) => {
        processJob = processor;
        return firstRuntime.getWorker(queue.name, processor, {
          prefix: redis.prefix,
          lockDuration: 1600,
          stalledInterval: 200,
          skipLockRenewal: true,
          skipStalledCheck: true
        });
      });
    mockGetVectors
      .mockImplementationOnce(async ({ inputs }) =>
        createMockVectorsResponse(inputs.map(({ input }) => input))
      )
      .mockImplementationOnce(async ({ inputs }) => {
        await releaseStalled.promise;
        return createMockVectorsResponse(inputs.map(({ input }) => input));
      })
      .mockImplementationOnce(async ({ inputs }) => {
        await releaseRecovery.promise;
        return createMockVectorsResponse(inputs.map(({ input }) => input));
      });
    mockVectorInsert
      .mockResolvedValueOnce({ insertIds: ['committed-vector'] })
      .mockResolvedValueOnce({ insertIds: ['recovered-vector'] })
      .mockResolvedValueOnce({ insertIds: ['late-vector'] });

    try {
      const { rebuild, scope } = await createRebuildContext();
      await insertDatasetDataDoc({
        ...scope,
        q: 'A second indexed chunk',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'Another index',
            dataId: 'second-old-vector'
          }
        ],
        indexStatus: DatasetDataIndexStatusEnum.indexed
      });
      expect(await rebuild()).toMatchObject({ code: 200 });
      const jobId = await queue.getDeduplicationJobId(scope.collectionId);
      expect(jobId).toEqual(expect.any(String));
      const first = await initDatasetTrainingWorker();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(2), { timeout: 5000 });
      const pending = await findOneDatasetDataDoc({
        ...scope,
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning
      });
      if (!pending) throw new Error('Expected a rebuild chunk in progress');
      const countCommitted = () =>
        countDatasetDataDocs({ ...scope, 'indexes.dataId': 'committed-vector' });
      expect(await countCommitted()).toBe(1);
      const firstRun = (
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      )?.training?.runId;
      expect(firstRun).toEqual(expect.any(String));
      expect(await (await queue.client).pttl(queue.toKey(`${jobId}:lock`))).toBeGreaterThan(0);
      await first.pause(true);

      if (!processJob) throw new Error('The first worker must register the document processor');
      const second = secondRuntime.getWorker(queue.name, processJob, {
        prefix: redis.prefix,
        stalledInterval: 200
      });
      const stalled = vi.fn();
      const active = vi.fn();
      second.on('stalled', stalled);
      second.on('active', (job) => active(job.id));
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(3), { timeout: 10_000 });
      expect(stalled).toHaveBeenCalledWith(jobId, 'active');
      expect(active).toHaveBeenCalledExactlyOnceWith(jobId);
      const recoveryRun = (
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      )?.training?.runId;
      expect(recoveryRun).toEqual(expect.any(String));
      expect(recoveryRun).not.toBe(firstRun);

      releaseRecovery.resolve();
      await vi.waitFor(
        async () => {
          expect(await findDatasetDataDocById(pending._id)).toMatchObject({
            indexes: [{ dataId: 'recovered-vector' }]
          });
        },
        { timeout: 10_000 }
      );
      releaseStalled.resolve();
      await recoverLateVector(scope, 'late-vector', 'recovered-vector');
      expect(mockGetVectors).toHaveBeenCalledTimes(3);
      expect(await countCommitted()).toBe(1);
      expect(await findDatasetDataDocById(pending._id)).toMatchObject({
        indexes: [{ dataId: 'recovered-vector' }]
      });
    } finally {
      releaseStalled.resolve();
      releaseRecovery.resolve();
      performance.documentChunkMaxProcess = previousConcurrency;
      registerFirst.mockRestore();
      try {
        await Promise.all([firstRuntime.close(), secondRuntime.close()]);
      } finally {
        await redis.close();
      }
    }
  }
);

it.skipIf(!redisUrl)(
  'rejects an in-flight rebuild after the dataset delete is accepted',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const release = Promise.withResolvers<void>();
    mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
      await release.promise;
      return createMockVectorsResponse(inputs.map(({ input }) => input));
    });
    mockVectorInsert.mockResolvedValueOnce({ insertIds: ['late-vector'] });

    try {
      const { indexed, rebuild, root, scope } = await createRebuildContext();
      expect(await rebuild()).toMatchObject({ code: 200 });
      await initDatasetTrainingWorker();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledOnce(), { timeout: 5000 });

      expect(
        await Call(deleteDatasetHandler, { auth: root, query: { id: scope.datasetId } })
      ).toMatchObject({ code: 200 });
      expect(await injectRepo(DatasetRepoToken).findById({ id: scope.datasetId })).toMatchObject({
        deleteTime: expect.any(Date)
      });
      release.resolve();

      await recoverLateVector(scope, 'late-vector', 'old-vector');
      expect(await findDatasetDataDocById(indexed._id)).toMatchObject({
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
        indexes: [{ dataId: 'old-vector' }]
      });
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
          ?.training
      ).not.toHaveProperty('runId');
    } finally {
      release.resolve();
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'resumes a running rebuild after rejecting a stale worker commit',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const release = Promise.withResolvers<void>();
    mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
      await release.promise;
      return createMockVectorsResponse(inputs.map(({ input }) => input));
    });
    mockVectorInsert
      .mockResolvedValueOnce({ insertIds: ['stale-vector'] })
      .mockResolvedValueOnce({ insertIds: ['recovered-vector'] });

    try {
      const { indexed, rebuild, scope } = await createRebuildContext();
      expect(await rebuild()).toMatchObject({ code: 200 });
      const queue = datasetTrainingMQService.getQueue();
      await initDatasetTrainingWorker();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalled(), { timeout: 5000 });
      expect(await findDatasetDataDocById(indexed._id)).toMatchObject({
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning
      });
      // 模拟领取权已经转移，旧模型请求仍可能晚到。
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(scope.collectionId) },
          { $set: { 'training.runId': 'replacement-run' } }
        );
      release.resolve();

      await vi.waitFor(
        async () => {
          const data = await findDatasetDataDocById(indexed._id);
          expect(data).not.toHaveProperty('indexStatus');
          expect(data?.indexes?.[0].dataId).toBe('recovered-vector');
          expect(
            (await queue.getDeduplicationJobId(scope.collectionId)) ?? undefined
          ).toBeUndefined();
          expect(
            (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
              ?.training
          ).toBeUndefined();
        },
        { timeout: 10_000 }
      );
      await recoverLateVector(scope, 'stale-vector', 'recovered-vector');
    } finally {
      release.resolve();
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'claims rebuild chunks in batches and rebuilds them with the new model',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentChunkMaxProcess;
    performance.documentChunkMaxProcess = 2;
    const release = Promise.withResolvers<void>();
    mockGetVectors.mockImplementation(async ({ inputs }) => {
      await release.promise;
      return createMockVectorsResponse(inputs.map(({ input }) => input));
    });

    try {
      const { indexed, rebuild, nextModel, detail, scope } = await createRebuildContext();
      await insertDatasetDataDocs(
        ['Second index', 'Third index'].map((text) => ({
          ...scope,
          q: text,
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.custom,
              text,
              dataId: 'old-' + text.replace(/\s+/g, '-')
            }
          ],
          indexStatus: DatasetDataIndexStatusEnum.indexed
        }))
      );
      expect(await rebuild()).toMatchObject({ code: 200 });
      const before = await injectRepo(DatasetCollectionRepoToken).findById({
        id: scope.collectionId
      });
      if (!before?.training) throw new Error('Expected a rebuild training round');
      const queue = datasetTrainingMQService.getQueue();
      expect(
        (await queue.getJobs(['waiting', 'prioritized', 'active']))
          .filter(({ data }) => data.collectionId === scope.collectionId)
          .map(({ data }) => data)
      ).toEqual([{ collectionId: scope.collectionId }]);
      expect(await countLegacyDatasetTrainingDocs({ collectionId: scope.collectionId })).toBe(0);

      await initDatasetTrainingWorker();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(2), { timeout: 5000 });
      expect(
        await countDatasetDataDocs({
          ...scope,
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning
        })
      ).toBe(2);
      expect(
        await countDatasetDataDocs({
          ...scope,
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
        })
      ).toBe(1);
      // 第一次递增领取文档，第二次递增同时领取两块。模型结果此时还未返回。
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toMatchObject({
        training: { revision: before.training.revision + 2 }
      });
      release.resolve();

      await vi.waitFor(
        async () => {
          expect(await detail()).toMatchObject({
            code: 200,
            data: {
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
          expect(
            (await queue.getDeduplicationJobId(scope.collectionId)) ?? undefined
          ).toBeUndefined();
        },
        { timeout: 10_000 }
      );
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.objectContaining({ modelId: nextModel.modelId })
        })
      );
      const result = await findDatasetDataDocById(indexed._id);
      expect(result?.indexStatus).toBeUndefined();
      expect(result?.indexes).toMatchObject([
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'Saved index',
          dataId: expect.any(String)
        }
      ]);
      expect(result?.indexes[0].dataId).not.toBe('old-vector');
      expect(
        await connectionMongo.connection.db
          ?.collection('usages')
          .countDocuments({ teamId: new Types.ObjectId(scope.teamId) })
      ).toBe(1);
    } finally {
      release.resolve();
      performance.documentChunkMaxProcess = previousConcurrency;
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'retries and deletes failed model rebuild tasks through the public APIs',
  async () => {
    const redis = await openTrainingQueue(redisUrl);

    let rejectEmbedding = true;
    mockGetVectors.mockImplementation(async ({ inputs }) => {
      if (rejectEmbedding) throw new Error('Rebuild embedding failed');
      return createMockVectorsResponse(inputs.map(({ input }) => input));
    });
    try {
      const { root, scope, indexed, detail, rebuild } = await createRebuildContext();
      const deleted = await insertDatasetDataDoc({
        ...scope,
        q: 'Another stored chunk',
        indexes: [
          { type: DatasetDataIndexTypeEnum.custom, text: 'Other index', dataId: 'removed-vector' }
        ],
        indexStatus: DatasetDataIndexStatusEnum.indexed
      });
      const { collectionId } = scope;
      const queue = datasetTrainingMQService.getQueue();
      const errors = () =>
        Call(getTrainingErrorHandler, {
          auth: root,
          body: { collectionId, pageSize: 10, offset: 0 }
        });
      expect((await rebuild()).code).toBe(200);
      const billBefore = (
        await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })
      )?.training?.usageId;
      expect(billBefore).toBeDefined();
      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          expect(await detail()).toMatchObject({
            code: 200,
            data: { activeTrainingAmount: 0, finalErrorAmount: 2 }
          });
          expect((await queue.getDeduplicationJobId(collectionId)) ?? undefined).toBeUndefined();
        },
        { timeout: 10_000 }
      );
      expect(await errors()).toMatchObject({
        code: 200,
        data: {
          total: 2,
          list: expect.arrayContaining(
            [indexed, deleted].map(({ _id }) =>
              expect.objectContaining({
                _id: String(_id),
                mode: TrainingModeEnum.rebuildIndex,
                errorMsg: 'Rebuild embedding failed'
              })
            )
          )
        }
      });
      expect(
        await Call(trainingDetailHandler, { auth: root, query: { collectionId } })
      ).toMatchObject({
        code: 200,
        data: { errorCounts: { rebuildIndex: 2 }, trainingCounts: { rebuildIndex: 0 } }
      });

      rejectEmbedding = false;
      expect(
        (
          await Call(retryTrainingHandler, {
            auth: root,
            body: { collectionId, dataId: String(indexed._id) }
          })
        ).code
      ).toBe(200);
      await vi.waitFor(
        async () => {
          expect((await findDatasetDataDocById(indexed._id))?.indexStatus).toBeUndefined();
          expect((await queue.getDeduplicationJobId(collectionId)) ?? undefined).toBeUndefined();
        },
        { timeout: 10_000 }
      );
      expect(
        String(
          (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))?.training
            ?.usageId
        )
      ).toBe(String(billBefore));

      expect(
        (
          await Call(deleteTrainingDataHandler, {
            auth: root,
            body: { collectionId, dataId: String(deleted._id) }
          })
        ).code
      ).toBe(200);
      expect(await findDatasetDataDocById(deleted._id)).toBeNull();
      expect(mockVectorDelete).toHaveBeenCalledWith(
        expect.objectContaining({ idList: ['removed-vector'] })
      );
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))?.training
      ).toBeUndefined();
      expect(await errors()).toMatchObject({ code: 200, data: { total: 0 } });
      expect(
        await connectionMongo.connection.db
          ?.collection('usages')
          .countDocuments({ teamId: new Types.ObjectId(scope.teamId) })
      ).toBe(1);
    } finally {
      await redis.close();
    }
  }
);
