import detailHandler from '@/pages/api/core/dataset/collection/detail';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import {
  countDatasetDataDocs,
  findOneDatasetDataDoc,
  getDatasetDataMongoModel
} from '@test/utils/datasetDataFixture';
import * as trainingProgress from '@fastgpt/service/core/dataset/training/mongo/progress';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>()),
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

async function createIndexDocument() {
  const { root, scope } = await createDatasetCollectionFixture();
  const { embedding, llm } = getModelTestDefaults();
  if (embedding?.modelId) {
    await injectRepo(DatasetRepoToken).updateEmbeddingModel({
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      vectorModelId: embedding.modelId
    });
  }
  if (llm?.modelId) {
    await injectRepo(DatasetRepoToken).updateConfigById({
      id: scope.datasetId,
      data: { agentModelId: llm.modelId }
    });
  }
  const { collectionId } = scope;
  return {
    collectionId,
    push: (chunks: string[]) =>
      Call(pushHandler, {
        auth: root,
        body: {
          collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: chunks.map((q) => ({ q }))
        }
      }),
    detail: () => Call(detailHandler, { auth: root, query: { id: collectionId } }),
    training: async () =>
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))?.training,
    countPending: () =>
      countDatasetDataDocs({
        collectionId,
        indexStatus: DatasetDataIndexStageEnum.index
      })
  };
}

it.skipIf(!redisUrl)('retries the same document job with bounded exponential backoff', async () => {
  const redis = await openTrainingQueue(redisUrl);
  const findIndexWork = vi.spyOn(getDatasetDataMongoModel(), 'find');

  try {
    const { root, scope } = await createDatasetCollectionFixture();
    const models = getModelTestDefaults();
    if (models.embedding?.modelId) {
      await injectRepo(DatasetRepoToken).updateEmbeddingModel({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        vectorModelId: models.embedding.modelId
      });
    }
    if (models.llm?.modelId) {
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: scope.datasetId,
        data: { agentModelId: models.llm.modelId }
      });
    }
    const queue = datasetTrainingMQService.getQueue();
    await queue.pause();
    expect(
      await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: scope.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'This chunk survives a temporary MongoDB read failure.' }]
        }
      })
    ).toMatchObject({ code: 200, data: { insertLen: 1 } });
    const jobId = await queue.getDeduplicationJobId(scope.collectionId);
    if (!jobId) throw new Error('Expected a document training job');
    expect((await queue.getJob(jobId))?.opts.attempts).toBe(3);

    const failRead = () => {
      throw new Error('Temporary index work read failure');
    };
    findIndexWork.mockImplementationOnce(failRead).mockImplementationOnce(failRead);
    mockGetVectors.mockClear();
    const worker = await initDatasetTrainingWorker();
    const retries: { attempt: number; delay: number }[] = [];
    const completed = vi.fn();
    worker.on('failed', (job) => {
      if (job?.id === jobId) retries.push({ attempt: job.attemptsMade, delay: job.delay });
    });
    worker.on('completed', (job) => completed(job.id, job.attemptsMade));
    await queue.resume();

    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(jobId, 3), { timeout: 10_000 });
    expect(retries).toEqual([
      { attempt: 1, delay: 1000 },
      { attempt: 2, delay: 2000 }
    ]);
    expect(mockGetVectors).toHaveBeenCalledOnce();
    const data = await findOneDatasetDataDoc(scope);
    expect(data?.indexes).toHaveLength(1);
    expect(data).not.toHaveProperty('indexError');
  } finally {
    findIndexWork.mockRestore();
    await redis.close();
  }
});

it.skipIf(!redisUrl)('keeps the current job after progress cleanup fails', async () => {
  const redis = await openTrainingQueue(redisUrl);
  const performance = getSystemInstanceConfig().performance.dataset;
  const previousChunkConcurrency = performance.documentChunkMaxProcess;
  performance.documentChunkMaxProcess = 1;
  const cleanup = vi
    .spyOn(trainingProgress, 'clearDatasetTrainingProgress')
    .mockRejectedValueOnce(new Error('Item progress cleanup failed'))
    .mockRejectedValueOnce(new Error('Batch progress cleanup failed'));

  try {
    const document = await createIndexDocument();
    const queue = datasetTrainingMQService.getQueue();
    await queue.pause();
    expect(await document.push(['First progress chunk', 'Second progress chunk'])).toMatchObject({
      code: 200,
      data: { insertLen: 2 }
    });
    const jobId = await queue.getDeduplicationJobId(document.collectionId);
    if (!jobId) throw new Error('Expected the document training job');

    const completed = vi.fn();
    const worker = await initDatasetTrainingWorker();
    worker.on('completed', (job) => completed(job.id, job.attemptsMade));
    await queue.resume();

    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(completed).toHaveBeenCalledWith(jobId, 1);
    expect(cleanup.mock.calls[0]?.[0]).toMatchObject({ itemId: expect.any(String) });
    expect(cleanup.mock.calls[1]?.[0]).toEqual(cleanup.mock.calls[0]?.[0]);
    expect(await document.countPending()).toBe(0);
    await vi.waitFor(async () => expect(await document.training()).toBeUndefined());
  } finally {
    cleanup.mockRestore();
    performance.documentChunkMaxProcess = previousChunkConcurrency;
    await redis.close();
  }
});

it.skipIf(!redisUrl)(
  'keeps the 129th chunk in the same job and run before starting the next document',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentMaxProcess;
    const previousChunkConcurrency = performance.documentChunkMaxProcess;
    performance.documentMaxProcess = 1;
    performance.documentChunkMaxProcess = 3;
    const chunkCount = 129;
    const firstGroup = Promise.withResolvers<void>();
    const lastChunk = Promise.withResolvers<void>();
    const indexReads = vi.spyOn(getDatasetDataMongoModel(), 'find');
    const cleanup = vi
      .spyOn(trainingProgress, 'clearDatasetTrainingProgress')
      .mockRejectedValueOnce(new Error('Temporary item progress cleanup failure'));

    try {
      const large = await createIndexDocument();
      const small = await createIndexDocument();
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();

      // 注入首次投递故障，验证 API 仍确认 MongoDB 持久化的全部分块。
      const add = vi
        .spyOn(queue, 'addBulk')
        .mockRejectedValueOnce(new Error('Test Redis enqueue failed'));
      try {
        const chunks = Array.from(
          { length: chunkCount },
          (_, index) => `Large document chunk ${index}`
        );
        expect(await large.push(chunks)).toMatchObject({
          code: 200,
          data: { insertLen: chunkCount }
        });
        expect(add).toHaveBeenCalledTimes(1);
      } finally {
        add.mockRestore();
      }
      expect(await queue.getDeduplicationJobId(large.collectionId)).toBeFalsy();
      expect(await large.detail()).toMatchObject({ data: { activeTrainingAmount: chunkCount } });

      await reconcileDatasetTrainingDocuments();
      const largeJobId = await queue.getDeduplicationJobId(large.collectionId);
      if (!largeJobId) throw new Error('Expected a document training job');

      // 阻塞第一组调用，确认单篇文档可以同时开始三条任务。
      mockGetVectors.mockClear().mockImplementation(async ({ inputs }) => {
        const call = mockGetVectors.mock.calls.length;
        if (call <= 3) await firstGroup.promise;
        if (call === chunkCount) await lastChunk.promise;
        return createMockVectorsResponse(inputs.map(({ input }) => input));
      });
      const events: [string, string | undefined][] = [];
      const worker = await initDatasetTrainingWorker();
      expect(await queue.getGlobalConcurrency()).toBe(1);
      worker.on('active', (job) => events.push(['active', job.id]));
      worker.on('completed', (job) => events.push(['completed', job.id]));
      await queue.resume();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(3), { timeout: 5000 });
      const runId = (await large.training())?.runId;
      expect(runId).toEqual(expect.any(String));
      expect(await small.push(['One short document chunk'])).toMatchObject({ code: 200 });
      const smallJobId = await queue.getDeduplicationJobId(small.collectionId);
      if (!smallJobId) throw new Error('Expected the short document training job');
      firstGroup.resolve();

      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(chunkCount), {
        timeout: 30_000
      });
      expect(await large.countPending()).toBe(1);
      const training = await large.training();
      expect(training?.runId).toBe(runId);
      expect(Object.values(training?.runningItems ?? {})).toEqual(['index']);
      expect(await queue.getDeduplicationJobId(large.collectionId)).toBe(largeJobId);
      expect(await (await queue.getJob(largeJobId))?.getState()).toBe('active');
      expect(await (await queue.getJob(smallJobId))?.getState()).toBe('waiting');
      expect(events).toEqual([['active', largeJobId]]);
      const indexLimits = indexReads.mock.results.flatMap((result) =>
        result.type === 'return' &&
        String(result.value.getFilter().collectionId) === large.collectionId
          ? [result.value.getOptions().limit]
          : []
      );
      expect(indexLimits).toEqual([128, 128]);

      lastChunk.resolve();

      await vi.waitFor(
        async () => {
          expect(events).toEqual([
            ['active', largeJobId],
            ['completed', largeJobId],
            ['active', smallJobId],
            ['completed', smallJobId]
          ]);
          for (const document of [large, small]) {
            expect(await document.detail()).toMatchObject({
              code: 200,
              data: {
                activeTrainingAmount: 0,
                finalErrorAmount: 0,
                slowestTrainingStatus: CollectionTrainingStatusEnum.ready
              }
            });
          }
        },
        { timeout: 8000 }
      );
    } finally {
      firstGroup.resolve();
      lastChunk.resolve();
      performance.documentMaxProcess = previousConcurrency;
      performance.documentChunkMaxProcess = previousChunkConcurrency;
      indexReads.mockRestore();
      cleanup.mockRestore();
      mockGetVectors.mockReset();
      await redis.close();
    }
  },
  45_000
);

it.skipIf(!redisUrl).each(['completed', 'periodic reconciliation'] as const)(
  'uses %s to requeue work appended after the final empty read',
  async (recovery) => {
    const redis = await openTrainingQueue(redisUrl);
    const release = Promise.withResolvers<void>();
    const clearProgress = trainingProgress.clearDatasetTrainingProgress;
    const cleanup = vi.spyOn(trainingProgress, 'clearDatasetTrainingProgress');
    try {
      const document = await createIndexDocument();
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();
      expect(await document.push(['Initial source chunk'])).toMatchObject({ code: 200 });
      const firstJobId = await queue.getDeduplicationJobId(document.collectionId);
      if (!firstJobId) throw new Error('Expected the initial training job');

      // Worker 已查空，拦在释放 runId 之前，此时 Redis 去重键仍属于第一个 Job。
      cleanup.mockImplementation(async (params, tx) => {
        if (params.run.collectionId === document.collectionId && params.itemId === undefined) {
          await release.promise;
        }
        return clearProgress(params, tx);
      });
      const finished = vi.fn();
      const worker = await initDatasetTrainingWorker();
      if (recovery === 'periodic reconciliation') worker.removeAllListeners('completed');
      worker.on('completed', (job) => finished(job.id));
      await queue.resume();

      await vi.waitFor(
        () =>
          expect(cleanup).toHaveBeenCalledWith({
            run: { collectionId: document.collectionId, runId: expect.any(String) }
          }),
        { timeout: 5000 }
      );
      expect(await document.countPending()).toBe(0);
      expect(await document.push(['Chunk appended after the worker found no work'])).toMatchObject({
        code: 200,
        data: { insertLen: 1 }
      });
      expect(await queue.getDeduplicationJobId(document.collectionId)).toBe(firstJobId);
      expect(await (await queue.getJob(firstJobId))?.getState()).toBe('active');
      release.resolve();

      if (recovery === 'periodic reconciliation') {
        await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith(firstJobId));
        expect(await queue.getDeduplicationJobId(document.collectionId)).toBeFalsy();
        expect(await document.countPending()).toBe(1);
        await reconcileDatasetTrainingDocuments();
      }

      await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(2), { timeout: 8000 });
      expect(finished).toHaveBeenNthCalledWith(1, firstJobId);
      expect(finished.mock.calls[1]?.[0]).not.toBe(firstJobId);
      expect(await document.countPending()).toBe(0);
      if (recovery === 'periodic reconciliation') await reconcileDatasetTrainingDocuments();
      await vi.waitFor(async () => expect(await document.training()).toBeUndefined());
    } finally {
      release.resolve();
      cleanup.mockRestore();
      await redis.close();
    }
  },
  20_000
);

it.skipIf(!redisUrl)(
  'drains the current group on queue pause and resumes only pending work',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentChunkMaxProcess;
    performance.documentChunkMaxProcess = 2;
    const group = Promise.withResolvers<void>();

    try {
      const document = await createIndexDocument();
      expect(
        await document.push(['Pause chunk A', 'Pause chunk B', 'Pause chunk C'])
      ).toMatchObject({
        code: 200,
        data: { insertLen: 3 }
      });
      mockGetVectors.mockClear();
      for (let i = 0; i < 2; i++) {
        mockGetVectors.mockImplementationOnce(async ({ inputs }) => {
          await group.promise;
          return createMockVectorsResponse(inputs.map(({ input }) => input));
        });
      }
      const queue = datasetTrainingMQService.getQueue();
      const firstJobId = await queue.getDeduplicationJobId(document.collectionId);
      await initDatasetTrainingWorker();
      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledTimes(2), { timeout: 5000 });
      const active = await document.training();

      await queue.pause();
      expect(await queue.getActiveCount()).toBe(1);
      expect(await document.countPending()).toBe(3);
      group.resolve();
      await vi.waitFor(async () => {
        expect(await queue.getActiveCount()).toBe(0);
        expect(await queue.getJobCounts('paused')).toEqual({ paused: 1 });
      });
      expect(await queue.getDeduplicationJobId(document.collectionId)).not.toBe(firstJobId);
      expect(await document.countPending()).toBe(1);
      expect(await document.training()).toMatchObject({
        status: 'active',
        usageId: active?.usageId
      });
      expect(await document.training()).not.toHaveProperty('runId');
      expect(await document.training()).not.toHaveProperty('runningItems');
      expect(mockGetVectors).toHaveBeenCalledTimes(2);

      await queue.resume();
      await vi.waitFor(async () => expect(await document.training()).toBeUndefined(), {
        timeout: 8000
      });
      expect(await document.countPending()).toBe(0);
      expect(mockGetVectors).toHaveBeenCalledTimes(3);
    } finally {
      group.resolve();
      performance.documentChunkMaxProcess = previousConcurrency;
      mockGetVectors.mockReset();
      await redis.close();
    }
  }
);
