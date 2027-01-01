import linkHandler from '@/pages/api/core/dataset/collection/create/link';
import rebuildHandler from '@/pages/api/core/dataset/training/rebuildEmbedding';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetTrainingJobData } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { DatasetCollectionDataProcessModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { normalizeEmbeddingError } from '@fastgpt/service/core/ai/embedding/error';
import { ModelRequestError } from '@fastgpt/service/core/ai/error';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { getRootUser } from '@test/datas/users';
import { mockListVectorIds, mockVectorDelete, mockVectorInsert } from '@test/mocks/common/vector';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { findDatasetDataDocById, insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { Call } from '@test/utils/request';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  queuePaused: false,
  delays: [] as number[],
  onDelay: undefined as ((ms: number) => Promise<void> | void) | undefined,
  processJob: undefined as ((job: { data: DatasetTrainingJobData }) => Promise<unknown>) | undefined
}));

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.unmock(import('@fastgpt/service/core/ai/model/catalog/service'));
vi.mock('@fastgpt/dal/redis/bullmq/services/datasetTraining', () => ({
  datasetTrainingMQService: {
    getQueue: () => ({
      isPaused: async () => state.queuePaused,
      setGlobalConcurrency: vi.fn().mockResolvedValue(undefined)
    }),
    enqueueBatch: vi.fn().mockResolvedValue([]),
    getWorker: (processor: (job: { data: DatasetTrainingJobData }) => Promise<unknown>) => {
      state.processJob = processor;
      const worker = {
        concurrency: 1,
        off: vi.fn(),
        on: vi.fn()
      };
      worker.off.mockReturnValue(worker);
      worker.on.mockReturnValue(worker);
      return worker;
    }
  }
}));
vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>()),
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('@fastgpt/global/common/system/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/common/system/utils')>()),
  delay: vi.fn(async (ms: number) => {
    state.delays.push(ms);
    await state.onDelay?.(ms);
  })
}));

const createRebuildFixture = async () => {
  const fixture = await createDatasetCollectionFixture();
  const { root, scope } = fixture;
  const { llm, embedding } = getModelTestDefaults();
  if (!llm || !embedding) throw new Error('Default test models are not initialized');
  const nextModel = {
    ...embedding,
    modelId: '507f1f77bcf86cd799439061',
    model: 'rate-limit-rebuild-embedding',
    name: 'rate-limit-rebuild-embedding'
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
    q: 'Chunk text to rebuild',
    indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'Saved index', dataId: 'old-vector' }],
    indexStatus: DatasetDataIndexStatusEnum.indexed
  });
  const rebuildRes = await Call(rebuildHandler, {
    auth: root,
    body: { datasetId: scope.datasetId, vectorModelId: nextModel.modelId }
  });
  expect(rebuildRes.code).toBe(200);
  return { ...fixture, indexed };
};

const createParseFixture = async (link = 'https://example.com/payload.json') => {
  const root = await getRootUser();
  const { llm, embedding } = getModelTestDefaults();
  if (!llm || !embedding) throw new Error('Default test models are not initialized');
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Parse retry boundary dataset',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: embedding.modelId,
      agentModelId: llm.modelId
    }
  });
  const created = await Call(linkHandler, {
    auth: root,
    body: {
      datasetId: String(dataset._id),
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      link
    }
  });
  expect(created.code).toBe(200);
  return { collectionId: created.data.collectionId };
};

const runTrainingJob = (collectionId: string) => {
  if (!state.processJob) throw new Error('Expected dataset training worker processor');
  return state.processJob({ data: { collectionId } });
};

beforeAll(async () => {
  await initDatasetTrainingWorker();
});

beforeEach(() => {
  state.queuePaused = false;
  state.delays = [];
  state.onDelay = undefined;
  mockGetVectors.mockReset();
  mockVectorInsert.mockReset().mockResolvedValue({ insertIds: ['new-vector-1'] });
  mockVectorDelete.mockReset().mockResolvedValue(undefined);
  mockListVectorIds.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('documentWorker rate-limit retry boundaries', () => {
  it('retries upstream 429 without Retry-After header and succeeds on the second attempt', async () => {
    const { scope, indexed } = await createRebuildFixture();
    mockGetVectors
      .mockRejectedValueOnce(
        new ModelRequestError(ModelErrEnum.rateLimited, {
          category: 'rateLimited',
          retryable: true,
          upstreamStatus: 429
        })
      )
      .mockImplementationOnce(async ({ inputs }) =>
        createMockVectorsResponse(inputs.map(({ input }) => input))
      );

    await runTrainingJob(scope.collectionId);

    expect(mockGetVectors).toHaveBeenCalledTimes(2);
    expect(state.delays).toEqual([500]);
    const updated = await findDatasetDataDocById(indexed._id);
    expect(updated?.indexStatus).toBeUndefined();
    expect(updated?.indexError).toBeUndefined();
    expect(updated?.indexes[0]?.dataId).toBe('new-vector-1');
  });

  it('retries upstream 429 with Retry-After: 12 on rebuildIndex and succeeds on the second attempt', async () => {
    const { scope, indexed } = await createRebuildFixture();
    mockGetVectors
      .mockRejectedValueOnce(
        normalizeEmbeddingError({ status: 429, headers: { 'retry-after': '12' } })
      )
      .mockImplementationOnce(async ({ inputs }) =>
        createMockVectorsResponse(inputs.map(({ input }) => input))
      );

    await runTrainingJob(scope.collectionId);

    expect(mockGetVectors).toHaveBeenCalledTimes(2);
    expect(state.delays.reduce((sum, ms) => sum + ms, 0)).toBe(12_000);
    const updated = await findDatasetDataDocById(indexed._id);
    expect(updated?.indexStatus).toBeUndefined();
    expect(updated?.indexError).toBeUndefined();
    expect(updated?.indexErrorMsg).toBeUndefined();
    expect(updated?.indexes[0]?.dataId).toBe('new-vector-1');
  });

  it('stops without replaying from chunk 0 once the local chunk rate-limit waiter is exhausted', async () => {
    const { scope, indexed } = await createRebuildFixture();
    mockGetVectors.mockImplementation(async ({ waitForRateLimit }) => {
      expect(waitForRateLimit).toEqual(expect.any(Function));
      for (let attempt = 0; attempt <= 5; attempt++) {
        const shouldContinue = await waitForRateLimit!({ retryAfterMs: 60_000, attempt });
        if (!shouldContinue) break;
      }
      throw new ModelRequestError(ModelErrEnum.rateLimited, {
        category: 'rateLimited',
        retryable: true,
        retryAfterMs: 60_000,
        upstreamStatus: 429
      });
    });

    await runTrainingJob(scope.collectionId);

    // 本地分批等待器耗尽后直接标记失败（保留阶段并写入 indexError/indexErrorMsg），不再整项重放以免重复向量化已完成批次。
    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    const failed = await findDatasetDataDocById(indexed._id);
    expect(failed?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildIndexRunning);
    expect(failed?.indexError).toBe(true);
    expect(failed?.indexErrorMsg).toBeTruthy();
  });

  it('exits without marking failed when queue is paused or runId ownership is lost during rate-limit wait', async () => {
    // 1. 等待期间队列暂停
    const pausedFixture = await createRebuildFixture();
    mockGetVectors.mockImplementation(async ({ waitForRateLimit }) => {
      state.onDelay = () => {
        state.queuePaused = true;
      };
      const shouldContinue = await waitForRateLimit!({ retryAfterMs: 60_000, attempt: 0 });
      expect(shouldContinue).toBe(false);
      throw new ModelRequestError(ModelErrEnum.rateLimited, {
        category: 'rateLimited',
        retryable: true,
        retryAfterMs: 60_000,
        upstreamStatus: 429
      });
    });

    await runTrainingJob(pausedFixture.scope.collectionId);
    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    const pausedDoc = await findDatasetDataDocById(pausedFixture.indexed._id);
    expect(pausedDoc?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildIndexRunning);
    expect(pausedDoc?.indexError).toBeUndefined();
    expect(pausedDoc?.indexErrorMsg).toBeUndefined();

    // 2. 等待期间失去 runId 归属
    state.queuePaused = false;
    state.delays = [];
    mockGetVectors.mockReset();
    const lostRunFixture = await createRebuildFixture();
    mockGetVectors.mockImplementation(async ({ waitForRateLimit }) => {
      state.onDelay = async () => {
        await injectRepo(DatasetCollectionRepoToken).claimTrainingRun({
          collectionId: lostRunFixture.scope.collectionId,
          runId: 'other-worker-run-id'
        });
      };
      const shouldContinue = await waitForRateLimit!({ retryAfterMs: 60_000, attempt: 0 });
      expect(shouldContinue).toBe(false);
      throw new ModelRequestError(ModelErrEnum.rateLimited, {
        category: 'rateLimited',
        retryable: true,
        retryAfterMs: 60_000,
        upstreamStatus: 429
      });
    });

    await runTrainingJob(lostRunFixture.scope.collectionId);
    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    const lostRunDoc = await findDatasetDataDocById(lostRunFixture.indexed._id);
    expect(lostRunDoc?.indexStatus).toBe(DatasetDataIndexStageEnum.rebuildIndexRunning);
    expect(lostRunDoc?.indexError).toBeUndefined();
    expect(lostRunDoc?.indexErrorMsg).toBeUndefined();
  });
});

describe('documentWorker business error retry boundaries', () => {
  it.each([
    {
      label: 'unsupported file extension UserError',
      error: new UserError(
        'The current file extension is "json". Only the following file types are supported: .txt, .md.'
      ),
      expectedErrorMsg:
        'The current file extension is "json". Only the following file types are supported: .txt, .md.'
    },
    {
      label: 'deterministic 4xx registered parse error',
      error: new UserError(CommonErrEnum.pdfEncrypted),
      expectedErrorMsg: ERROR_RESPONSE[CommonErrEnum.pdfEncrypted].message
    }
  ])(
    'fails parse immediately on first attempt without retrying for $label',
    async ({ error, expectedErrorMsg }) => {
      const { collectionId } = await createParseFixture();
      const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockRejectedValue(error);

      await runTrainingJob(collectionId);

      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(state.delays).toEqual([]);
      const collection = await injectRepo(DatasetCollectionRepoToken).findById({
        id: collectionId
      });
      expect(collection?.training?.parse?.errorMsg).toBe(expectedErrorMsg);
    }
  );

  it.each([
    {
      label: 'registered 5xx UserError (pdfParseFailed)',
      error: new UserError(CommonErrEnum.pdfParseFailed),
      expectedErrorMsg: ERROR_RESPONSE[CommonErrEnum.pdfParseFailed].message
    },
    {
      label: 'ServerConfigError',
      error: new ServerConfigError('Default parse service is unavailable'),
      expectedErrorMsg: 'Default parse service is unavailable'
    },
    {
      label: 'unknown runtime Error',
      error: new Error('Temporary socket hang up'),
      expectedErrorMsg: 'Temporary socket hang up'
    }
  ])('preserves 3 attempts with 500ms backoff for $label', async ({ error, expectedErrorMsg }) => {
    const { collectionId } = await createParseFixture();
    const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockRejectedValue(error);

    await runTrainingJob(collectionId);

    expect(readSpy).toHaveBeenCalledTimes(3);
    expect(state.delays).toEqual([500, 500]);
    const collection = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collectionId
    });
    expect(collection?.training?.parse?.errorMsg).toBe(expectedErrorMsg);
  });
});
