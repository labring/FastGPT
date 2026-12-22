import fileHandler from '@/pages/api/core/dataset/collection/create/fileId';
import reTrainingHandler from '@/pages/api/core/dataset/collection/create/reTrainingCollection';
import detailHandler from '@/pages/api/core/dataset/collection/detail';
import deleteDataHandler from '@/pages/api/core/dataset/data/delete';
import indexCreateHandler from '@/pages/api/core/dataset/data/index/create';
import indexDeleteHandler from '@/pages/api/core/dataset/data/index/delete';
import indexUpdateHandler from '@/pages/api/core/dataset/data/index/update';
import insertDataHandler from '@/pages/api/core/dataset/data/insertData';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import updateDataHandler from '@/pages/api/core/dataset/data/update';
import deleteTrainingDataHandler from '@/pages/api/core/dataset/training/deleteTrainingData';
import updateTrainingDataHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import {
  deleteDatasetData,
  updateDatasetDataByIndexes,
  updateDatasetDataSystemIndexes
} from '@/service/core/dataset/data/data';
import {
  createDatasetDataIndex,
  deleteDatasetDataIndex,
  updateDatasetDataIndex
} from '@/service/core/dataset/data/dataIndex';
import {
  cancelDocumentTrainingTask,
  retryDocumentTrainingWork
} from '@/service/core/dataset/training/documentActions';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetTrainingPauseRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import type { DatasetParseChunkRepository } from '@fastgpt/dal/db/repos/datasetParseChunk/repo.type';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import type { UsageTaskRepository } from '@fastgpt/dal/db/repos/usageTask/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { hashStr } from '@fastgpt/global/common/string/tools';
import {
  ChunkSettingModeEnum,
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  ParagraphChunkAIModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { DatasetSchema, type DatasetDataItemType } from '@fastgpt/global/core/dataset/type';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import * as systemConstants from '@fastgpt/service/common/system/constants';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as s3Utils from '@fastgpt/service/common/s3/utils';
import {
  cleanupDeletedCollections,
  createCollectionAndInsertData,
  delCollection
} from '@fastgpt/service/core/dataset/collection/controller';
import { getOrCreateChunkImagePrefixId } from '@fastgpt/service/core/dataset/collection/entity';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createChunkImageKey } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { cleanupOrphanDatasetParseChunks } from '@fastgpt/service/core/dataset/training/mongo/progress';
import { assertDatasetCollectionWritableDuringSync } from '@fastgpt/service/core/dataset/training/orchestration';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { serviceEnv } from '@fastgpt/service/env';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as usageController from '@fastgpt/service/support/wallet/usage/controller';
import * as usageSubmit from '@fastgpt/service/support/wallet/usage/submit';
import * as fastgptProApi from '@fastgpt/service/thirdProvider/fastgptPro/api';
import { countPromptTokensInWorker } from '@fastgpt/service/worker/countGptMessagesTokens/count';
import { getRootUser } from '@test/datas/users';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { mockGetVectorCount, mockVectorDelete } from '@test/mocks/common/vector';
import { getModelTestDefaults } from '@test/modelCache';
import {
  countDatasetDataDocs,
  findDatasetDataDocs,
  insertDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

type RepoHooks = {
  onStagingCreateMany?: (
    orig: DatasetParseChunkRepository['createMany'],
    params: Parameters<DatasetParseChunkRepository['createMany']>[0]
  ) => ReturnType<DatasetParseChunkRepository['createMany']>;
  onStagingDeleteByIds?: (
    orig: DatasetParseChunkRepository['deleteByIds'],
    params: Parameters<DatasetParseChunkRepository['deleteByIds']>[0]
  ) => ReturnType<DatasetParseChunkRepository['deleteByIds']>;
  onCommitTrainingParseStaging?: (
    orig: DatasetCollectionRepository['commitTrainingParseStaging'],
    params: Parameters<DatasetCollectionRepository['commitTrainingParseStaging']>[0]
  ) => ReturnType<DatasetCollectionRepository['commitTrainingParseStaging']>;
  onFindActiveTrainingParseState?: (
    orig: DatasetCollectionRepository['findActiveTrainingParseState'],
    params: Parameters<DatasetCollectionRepository['findActiveTrainingParseState']>[0]
  ) => ReturnType<DatasetCollectionRepository['findActiveTrainingParseState']>;
  onAdvanceTrainingParsePromotion?: (
    orig: DatasetCollectionRepository['advanceTrainingParsePromotion'],
    params: Parameters<DatasetCollectionRepository['advanceTrainingParsePromotion']>[0]
  ) => ReturnType<DatasetCollectionRepository['advanceTrainingParsePromotion']>;
  onCompleteTrainingParse?: (
    orig: DatasetCollectionRepository['completeTrainingParse'],
    params: Parameters<DatasetCollectionRepository['completeTrainingParse']>[0]
  ) => ReturnType<DatasetCollectionRepository['completeTrainingParse']>;
  onFinishTrainingParseClearing?: (
    orig: DatasetCollectionRepository['finishTrainingParseClearing'],
    params: Parameters<DatasetCollectionRepository['finishTrainingParseClearing']>[0]
  ) => ReturnType<DatasetCollectionRepository['finishTrainingParseClearing']>;
  onDatasetDataDeleteByIds?: (
    orig: DatasetDataRepository['deleteByIds'],
    params: Parameters<DatasetDataRepository['deleteByIds']>[0]
  ) => ReturnType<DatasetDataRepository['deleteByIds']>;
  onUsageTaskRegister?: (
    orig: UsageTaskRepository['register'],
    ...args: Parameters<UsageTaskRepository['register']>
  ) => ReturnType<UsageTaskRepository['register']>;
  onAfterRunInTransactionCommit?: () => void;
};

const { mockCountPromptTokens, repoHooks, mockTempS3Objects } = vi.hoisted(() => ({
  mockCountPromptTokens: vi.fn(),
  repoHooks: {} as RepoHooks,
  mockTempS3Objects: new Map<string, string>()
}));

// 自定义索引依赖 tiktoken worker，CI 干净 checkout 无打包产物，按仓库既有测试约定复用纯函数实现。
vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: mockCountPromptTokens
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: mockCountPromptTokens
}));

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: async <T>(
      fn: Parameters<typeof actual.runInTransaction<T>>[0],
      options?: Parameters<typeof actual.runInTransaction<T>>[1]
    ): Promise<T> => {
      const result = await actual.runInTransaction(fn, options);
      repoHooks.onAfterRunInTransactionCommit?.();
      return result;
    }
  };
});

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const isDatasetParseChunkRepo = (
    repo: object,
    tokenName: string
  ): repo is DatasetParseChunkRepository =>
    tokenName === 'DatasetParseChunkRepository' && Boolean(repo);
  const isDatasetCollectionRepo = (
    repo: object,
    tokenName: string
  ): repo is DatasetCollectionRepository =>
    tokenName === 'DatasetCollectionRepository' && Boolean(repo);
  const isDatasetDataRepo = (repo: object, tokenName: string): repo is DatasetDataRepository =>
    tokenName === 'DatasetDataRepository' && Boolean(repo);
  const isUsageTaskRepo = (repo: object, tokenName: string): repo is UsageTaskRepository =>
    tokenName === 'UsageTaskRepository' && Boolean(repo);

  return {
    ...actual,
    injectRepo: <TRepo extends object>(
      token: Parameters<typeof actual.injectRepo<TRepo>>[0]
    ): TRepo => {
      const repo = actual.injectRepo(token);
      if (isDatasetParseChunkRepo(repo, token.name)) {
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'createMany') {
              return (params: Parameters<DatasetParseChunkRepository['createMany']>[0]) =>
                repoHooks.onStagingCreateMany
                  ? repoHooks.onStagingCreateMany(target.createMany.bind(target), params)
                  : target.createMany(params);
            }
            if (prop === 'deleteByIds') {
              return (params: Parameters<DatasetParseChunkRepository['deleteByIds']>[0]) =>
                repoHooks.onStagingDeleteByIds
                  ? repoHooks.onStagingDeleteByIds(target.deleteByIds.bind(target), params)
                  : target.deleteByIds(params);
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      if (isDatasetCollectionRepo(repo, token.name)) {
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'commitTrainingParseStaging') {
              return (
                params: Parameters<DatasetCollectionRepository['commitTrainingParseStaging']>[0]
              ) =>
                repoHooks.onCommitTrainingParseStaging
                  ? repoHooks.onCommitTrainingParseStaging(
                      target.commitTrainingParseStaging.bind(target),
                      params
                    )
                  : target.commitTrainingParseStaging(params);
            }
            if (prop === 'findActiveTrainingParseState') {
              return (
                params: Parameters<DatasetCollectionRepository['findActiveTrainingParseState']>[0]
              ) =>
                repoHooks.onFindActiveTrainingParseState
                  ? repoHooks.onFindActiveTrainingParseState(
                      target.findActiveTrainingParseState.bind(target),
                      params
                    )
                  : target.findActiveTrainingParseState(params);
            }
            if (prop === 'advanceTrainingParsePromotion') {
              return (
                params: Parameters<DatasetCollectionRepository['advanceTrainingParsePromotion']>[0]
              ) =>
                repoHooks.onAdvanceTrainingParsePromotion
                  ? repoHooks.onAdvanceTrainingParsePromotion(
                      target.advanceTrainingParsePromotion.bind(target),
                      params
                    )
                  : target.advanceTrainingParsePromotion(params);
            }
            if (prop === 'completeTrainingParse') {
              return (
                params: Parameters<DatasetCollectionRepository['completeTrainingParse']>[0]
              ) =>
                repoHooks.onCompleteTrainingParse
                  ? repoHooks.onCompleteTrainingParse(
                      target.completeTrainingParse.bind(target),
                      params
                    )
                  : target.completeTrainingParse(params);
            }
            if (prop === 'finishTrainingParseClearing') {
              return (
                params: Parameters<DatasetCollectionRepository['finishTrainingParseClearing']>[0]
              ) =>
                repoHooks.onFinishTrainingParseClearing
                  ? repoHooks.onFinishTrainingParseClearing(
                      target.finishTrainingParseClearing.bind(target),
                      params
                    )
                  : target.finishTrainingParseClearing(params);
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      if (isDatasetDataRepo(repo, token.name)) {
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'deleteByIds') {
              return (params: Parameters<DatasetDataRepository['deleteByIds']>[0]) =>
                repoHooks.onDatasetDataDeleteByIds
                  ? repoHooks.onDatasetDataDeleteByIds(target.deleteByIds.bind(target), params)
                  : target.deleteByIds(params);
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      if (isUsageTaskRepo(repo, token.name)) {
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'register') {
              return (...args: Parameters<UsageTaskRepository['register']>) =>
                repoHooks.onUsageTaskRegister
                  ? repoHooks.onUsageTaskRegister(target.register.bind(target), ...args)
                  : target.register(...args);
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      return repo;
    }
  };
});

vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>()),
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));
let mockUploadCounter = 0;
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: async () => ({ filename: 'large-import.csv' }),
    upload: async ({
      datasetId,
      filename,
      buffer
    }: {
      datasetId: string;
      filename: string;
      buffer?: Buffer;
    }) => {
      mockUploadCounter += 1;
      const key = `dataset/${datasetId}/tmp-${mockUploadCounter}-${filename}`;
      await injectRepo(S3TtlRepoToken).create({
        minioKey: key,
        bucketName: S3Buckets.private,
        expiredTime: new Date(Date.now() + 3 * 60 * 60 * 1000)
      });
      mockTempS3Objects.set(key, (buffer ?? Buffer.alloc(0)).toString('utf-8'));
      return key;
    },
    getDatasetRawTextObject: async ({ key, datasetId }: { key: string; datasetId: string }) => {
      if (!key.startsWith(`dataset/${datasetId}/`)) {
        throw new Error('Invalid dataset file key');
      }
      const value = mockTempS3Objects.get(key);
      if (value === undefined) {
        throw new Error(`Temp S3 object not found: ${key}`);
      }
      return value;
    }
  })
}));

const countStagedChunksForRun = async ({
  teamId,
  datasetId,
  collectionId,
  parseRunId
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  parseRunId: string;
}) => {
  const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
  const { items, hasMore } = await stagingRepo.listBatchForPromotion({
    teamId,
    datasetId,
    collectionId,
    parseRunId,
    limit: 2000
  });
  expect(hasMore).toBe(false);
  return items.length;
};

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

const buildStructuredChunks = (count: number) =>
  Array.from({ length: count }, (_, idx) => ({
    q: `Question #${idx}`,
    a: `Answer #${idx}`,
    indexes: idx % 10 === 0 ? [`custom-idx-${idx}`] : [],
    metadata: idx % 20 === 0 ? { batch: Math.floor(idx / 500), row: idx } : undefined
  }));

const createStagingTestContext = async ({
  trainingType = DatasetCollectionDataProcessModeEnum.backup,
  autoIndexes,
  chunkSettingMode,
  paragraphChunkAIMode
}: {
  trainingType?: DatasetCollectionDataProcessModeEnum;
  autoIndexes?: boolean;
  chunkSettingMode?: ChunkSettingModeEnum;
  paragraphChunkAIMode?: ParagraphChunkAIModeEnum;
} = {}) => {
  const root = await getRootUser();
  const models = getModelTestDefaults();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Chunk landing dataset',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: models.embedding?.modelId,
      agentModelId: models.llm?.modelId
    }
  });
  const datasetId = String(dataset._id);
  const createCollection = async (filename = 'large-import.csv') => {
    const fileId = `dataset/${datasetId}/${filename}`;
    const res = await Call(fileHandler, {
      auth: root,
      body: {
        datasetId,
        fileId,
        trainingType,
        ...(autoIndexes !== undefined ? { autoIndexes } : {}),
        ...(chunkSettingMode !== undefined ? { chunkSettingMode } : {}),
        ...(paragraphChunkAIMode !== undefined ? { paragraphChunkAIMode } : {})
      }
    });
    expect(res.code).toBe(200);
    return { collectionId: res.data.collectionId as string, fileId };
  };
  const detail = (id: string) => Call(detailHandler, { auth: root, query: { id } });
  return { root, dataset, datasetId, createCollection, detail };
};

describe.skipIf(!redisUrl)('Plan A staged parse chunk landing and recovery', () => {
  const originalSynonymFlag = serviceEnv.DATASET_SYNONYM_ENABLED;

  beforeEach(() => {
    repoHooks.onStagingCreateMany = undefined;
    repoHooks.onStagingDeleteByIds = undefined;
    repoHooks.onCommitTrainingParseStaging = undefined;
    repoHooks.onFindActiveTrainingParseState = undefined;
    repoHooks.onAdvanceTrainingParsePromotion = undefined;
    repoHooks.onCompleteTrainingParse = undefined;
    repoHooks.onFinishTrainingParseClearing = undefined;
    repoHooks.onDatasetDataDeleteByIds = undefined;
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
    mockTempS3Objects.clear();
    Object.assign(serviceEnv, {
      DATASET_SYNONYM_ENABLED: false
    });
    mockCountPromptTokens.mockReset();
    mockCountPromptTokens.mockImplementation(async (text: string) =>
      countPromptTokensInWorker(text)
    );
    mockGetVectors.mockImplementation(async ({ inputs }) =>
      createMockVectorsResponse(inputs.map(({ input }) => input))
    );
  });

  afterEach(() => {
    repoHooks.onStagingCreateMany = undefined;
    repoHooks.onStagingDeleteByIds = undefined;
    repoHooks.onCommitTrainingParseStaging = undefined;
    repoHooks.onFindActiveTrainingParseState = undefined;
    repoHooks.onAdvanceTrainingParsePromotion = undefined;
    repoHooks.onCompleteTrainingParse = undefined;
    repoHooks.onFinishTrainingParseClearing = undefined;
    repoHooks.onDatasetDataDeleteByIds = undefined;
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
    mockTempS3Objects.clear();
    Object.assign(serviceEnv, {
      DATASET_SYNONYM_ENABLED: originalSynonymFlag
    });
    vi.restoreAllMocks();
  });

  it('streams structured CSV directly into 500-row staging batches and promotes exact formal rows', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    const csvRows = ['q,a,index'];
    for (let i = 0; i < 1200; i += 1) {
      csvRows.push(`"Stream Q #${i}","Stream A #${i}","${i % 10 === 0 ? `s-idx-${i}` : ''}"`);
    }
    const rawCsv = csvRows.join('\n');

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'stream-1200.csv',
      rawText: rawCsv
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    const pageSizes: number[] = [];
    repoHooks.onStagingCreateMany = async (orig, params) => {
      pageSizes.push(params.items.length);
      return orig(params);
    };

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.backup
      });
      const { collectionId } = await createCollection('stream-1200.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 25_000 }
      );

      // 流式解析按 500 条分页直接落暂存，共 3 页（500 + 500 + 200），不经全量数组
      expect(pageSizes).toEqual([500, 500, 200]);
      const docs = await findDatasetDataDocs({ collectionId });
      expect(docs).toHaveLength(1200);
      expect(docs[0]).toMatchObject({ q: 'Stream Q #0', a: 'Stream A #0', chunkIndex: 0 });
      expect(docs[1199]).toMatchObject({
        q: 'Stream Q #1199',
        a: 'Stream A #1199',
        chunkIndex: 1199
      });
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId }
        })
      ).toBe(0);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 30_000);

  it('rejects cross-collection managed inline image references before staging with zero formal rows and zero embedding calls', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    mockGetVectors.mockClear();

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.backup
      });
      const { collectionId: otherColId } = await createCollection('other-collection.csv');
      const foreignPrefixId = await getOrCreateChunkImagePrefixId({
        teamId: String(root.teamId),
        datasetId,
        collectionId: otherColId
      });
      const foreignImageKey = createChunkImageKey({
        datasetId,
        chunkImagePrefixId: foreignPrefixId,
        filename: 'stolen.png'
      });

      const badBackupCsv = [
        'q,a',
        '"Valid row before bad image","ok"',
        `"Bad row with foreign image ![img](${foreignImageKey})","bad"`
      ].join('\n');

      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: 'foreign-image-backup.csv',
        rawText: badBackupCsv
      });

      const { collectionId } = await createCollection('foreign-image-backup.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toMatchObject({
            status: 'error',
            errorMsg: expect.stringMatching(/Image does not belong to this collection/)
          });
        },
        { timeout: 15_000 }
      );

      // 不生成任何正式分块，不残留任何暂存行，不触发任何向量模型调用
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId }
        })
      ).toBe(0);
      expect(mockGetVectors).not.toHaveBeenCalled();
    } finally {
      await redis.close();
    }
  }, 25_000);

  it('stages and promotes QA training chunks into dataset_qa_trainings with page-by-page staging and byte-budget safety', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'large-qa.txt',
      rawText: Array.from(
        { length: 12 },
        (_, idx) => `Section ${idx}: ${'QA content '.repeat(30)}`
      ).join('\n\n')
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    const stagedTargets: string[] = [];
    repoHooks.onStagingCreateMany = async (orig, params) => {
      stagedTargets.push(...params.items.map((item) => item.target ?? 'data'));
      return orig(params);
    };

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.qa,
        chunkSettingMode: ChunkSettingModeEnum.custom
      });
      const { collectionId } = await createCollection('large-qa.txt');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      expect(stagedTargets.length).toBeGreaterThan(0);
      expect(stagedTargets.every((target) => target === 'qa')).toBe(true);
      const qaItems = await datasetQaTrainingService.list({
        teamId: String(root.teamId),
        datasetId,
        collectionId,
        status: 'active'
      });
      expect(qaItems.length).toBe(stagedTargets.length);
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId }
        })
      ).toBe(0);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 25_000);

  it('creates asyncStaging collections first with temp S3 rawText (websiteProcessor path) and stages/promotes without re-fetching URL', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const s3TtlRepo = injectRepo(S3TtlRepoToken);

    const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText');

    try {
      const { root, dataset, datasetId } = await createStagingTestContext();
      const crawledText = Array.from(
        { length: 6 },
        (_, idx) => `Crawled webpage paragraph ${idx}: ${'content '.repeat(25)}`
      ).join('\n\n');

      const created = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: crawledText,
        asyncStaging: true,
        createCollectionParams: {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          type: DatasetCollectionTypeEnum.link,
          name: 'Crawled Page',
          rawLink: 'https://example.com/crawled-page'
        }
      });

      // 先建集合、零预暂存：不写入正式分块也不预先写暂存表，绑定 rawTextS3Key 并移除临时上传 TTL
      expect(created.results.insertLen).toBe(0);
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBe(0);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId: created.collectionId }
        })
      ).toBe(0);
      const initialCol = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      // hashRawText 仅在 Worker 暂存提交后落盘，避免异步容量/模型失败后被误判为已同步
      expect(initialCol?.hashRawText).toBeUndefined();
      const rawTextS3Key = initialCol?.training?.parse?.rawTextS3Key;
      expect(rawTextS3Key).toMatch(new RegExp(`^dataset/${datasetId}/`));
      expect(initialCol?.training?.parse).toEqual({
        status: 'active',
        rawTextS3Key
      });
      // 建集合同事务已移除上传期 3h TTL，防止队列积压/暂停导致临时正文被提前删掉
      expect(
        await s3TtlRepo.findPendingKeys({
          bucketName: S3Buckets.private,
          keys: [rawTextS3Key!]
        })
      ).toEqual([]);

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: created.collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      // 全程不重新抓取远端 URL，分块全部转正至正式表、暂存清空且 hashRawText 正式落盘
      expect(readSpy).not.toHaveBeenCalled();
      const landedCol = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      expect(landedCol?.hashRawText).toBe(hashStr(crawledText));
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBeGreaterThan(0);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId: created.collectionId }
        })
      ).toBe(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

  it.each([0, 500, 501, 1200])(
    'lands %i chunks via staging and promotion with exact metadata, indexes, and zero leftovers',
    async (chunkCount) => {
      const redis = await openTrainingQueue(redisUrl);
      const chunks = buildStructuredChunks(chunkCount);
      const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: `import-${chunkCount}.csv`,
        rawText: '',
        importedTable: { chunks, rawTextLength: chunkCount * 20 }
      });

      // 搬运转正完成后在向量阶段暂停，直接精确验证待索引正式分块，避免 1200 条重复 mock embedding 耗时
      const limitSpy = vi
        .spyOn(teamLimit, 'checkTeamAIPoints')
        .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);
      let createManyCalls = 0;
      repoHooks.onStagingCreateMany = async (orig, params) => {
        createManyCalls += 1;
        return orig(params);
      };

      try {
        const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
        const { root, datasetId, createCollection } = await createStagingTestContext();
        const { collectionId } = await createCollection(`import-${chunkCount}.csv`);

        await initDatasetTrainingWorker();
        await vi.waitFor(
          async () => {
            const col = await injectRepo(DatasetCollectionRepoToken).findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training?.parse).toBeUndefined();
          },
          { timeout: 20_000 }
        );

        const docs = await findDatasetDataDocs({ collectionId });
        expect(docs).toHaveLength(chunkCount);

        if (chunkCount === 0) {
          expect(createManyCalls).toBe(0);
        } else {
          const expectedPages = Math.ceil(chunkCount / 500);
          expect(createManyCalls).toBe(expectedPages);

          const sorted = [...docs].sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
          expect(sorted[0]).toMatchObject({
            q: 'Question #0',
            a: 'Answer #0',
            chunkIndex: 0,
            indexStatus: DatasetDataIndexStageEnum.index,
            metadata: { batch: 0, row: 0 },
            draftIndexes: [{ text: 'custom-idx-0' }]
          });
          expect(sorted[chunkCount - 1]).toMatchObject({
            q: `Question #${chunkCount - 1}`,
            a: `Answer #${chunkCount - 1}`,
            chunkIndex: chunkCount - 1,
            indexStatus: DatasetDataIndexStageEnum.index
          });
        }

        // 暂存表必须零残留
        expect(
          await stagingRepo.deleteBatchByScope({
            scope: { teamId: String(root.teamId), datasetId, collectionId }
          })
        ).toBe(0);
        expect(readSpy).toHaveBeenCalledTimes(1);
      } finally {
        await redis.close();
        limitSpy.mockRestore();
      }
    },
    30_000
  );

  it('keeps uncommitted staging 100% invisible to dataset_datas and preserves concurrent pushData on cancel', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const firstPageStaged = Promise.withResolvers<void>();
    const releaseSecondPage = Promise.withResolvers<void>();

    let pageCalls = 0;
    repoHooks.onStagingCreateMany = async (orig, params) => {
      pageCalls += 1;
      const inserted = await orig(params);
      if (pageCalls === 1) {
        firstPageStaged.resolve();
        await releaseSecondPage.promise;
      }
      return inserted;
    };

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'cancelable.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(1001), rawTextLength: 20_000 }
    });

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('cancelable.csv');

      await initDatasetTrainingWorker();
      await firstPageStaged.promise;

      // 暂存期间：正式表 0 条，parseRunId 尚未写入集合
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
      const colDuringStaging = await injectRepo(DatasetCollectionRepoToken).findById({
        id: collectionId,
        teamId: String(root.teamId)
      });
      expect(colDuringStaging?.training?.parse).toEqual({ status: 'active' });

      // 并发通过 pushData 手工追加 1 条分块
      const pushRes = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Concurrent manual chunk' }]
        }
      });
      expect(pushRes.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId })).toBe(1);

      // 取消未提交的 parse 任务：瞬时成功并释放原 runId
      const cancelled = await cancelDocumentTrainingTask({
        scope: { teamId: String(root.teamId), datasetId, collectionId },
        taskId: collectionId
      });
      expect(cancelled).toBe(true);
      releaseSecondPage.resolve();

      // 等待原 Worker 退出并自清暂存行；手工追加分块必须完好保留且可完成索引
      await vi.waitFor(
        async () => {
          const docs = await findDatasetDataDocs({ collectionId });
          expect(docs).toHaveLength(1);
          expect(docs[0].q).toBe('Concurrent manual chunk');
          expect(
            await stagingRepo.deleteBatchByScope({
              scope: { teamId: String(root.teamId), datasetId, collectionId }
            })
          ).toBe(0);
        },
        { timeout: 10_000 }
      );
    } finally {
      releaseSecondPage.resolve();
      await redis.close();
    }
  }, 20_000);

  it('recovers from mid-staging crash without polluting dataset_datas and completes cleanly on retry', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    let createCalls = 0;

    repoHooks.onStagingCreateMany = async (orig, params) => {
      createCalls += 1;
      if (createCalls === 2) {
        throw new Error('Simulated DB crash on staging page 2');
      }
      return orig(params);
    };

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'staging-crash.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(700), rawTextLength: 14_000 }
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('staging-crash.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await injectRepo(DatasetCollectionRepoToken).findById({
            id: collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      expect(await countDatasetDataDocs({ collectionId })).toBe(700);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId }
        })
      ).toBe(0);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 30_000);

  it('resumes promotion after commit outcome-unknown, mid-promotion crash, and page outcome-unknown with zero re-parse, zero duplicate rows, and rejects cancel after commit', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'promote-resume.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(1200), rawTextLength: 24_000 }
    });
    const usageSpy = vi.spyOn(usageController, 'pushLLMTrainingUsage');
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    // 1. 模拟原子提交阶段“服务端已真实提交 parseRunId 并释放锁，但响应丢失导致客户端收到 DbTransactionOutcomeUnknownError”
    let injectedCommitUnknown = false;
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      const committed = await orig(params);
      if (!injectedCommitUnknown) {
        injectedCommitUnknown = true;
        repoHooks.onAfterRunInTransactionCommit = () => {
          repoHooks.onAfterRunInTransactionCommit = undefined;
          throw new DbTransactionOutcomeUnknownError(new Error('Simulated commit unknown'));
        };
      }
      return committed;
    };

    // 2. 搬运第 1 页后暂停以验证提交后取消被拒绝，随后在第 2 页注入崩溃（由 BullMQ 重试续跑），
    //    并在续跑第 2 页时再注入一次单页事务 outcome-unknown 验证幂等重试。
    const page1Promoted = Promise.withResolvers<void>();
    const releaseAfterCancelCheck = Promise.withResolvers<void>();
    let deleteCalls = 0;
    let injectedMidCrash = false;
    let injectedPromoteUnknown = false;

    repoHooks.onStagingDeleteByIds = async (orig, params) => {
      deleteCalls += 1;
      if (deleteCalls === 2 && !injectedMidCrash) {
        injectedMidCrash = true;
        throw new Error('Simulated crash mid-promotion on page 2');
      }
      if (deleteCalls === 3 && !injectedPromoteUnknown) {
        injectedPromoteUnknown = true;
        throw new DbTransactionOutcomeUnknownError(new Error('Simulated promotion page unknown'));
      }
      const deleted = await orig(params);
      if (deleteCalls === 1) {
        page1Promoted.resolve();
        await releaseAfterCancelCheck.promise;
      }
      return deleted;
    };

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('promote-resume.csv');

      await initDatasetTrainingWorker();
      await page1Promoted.promise;

      // 提交并进入搬运后，取消解析必须被拒绝
      const cancelRejected = await cancelDocumentTrainingTask({
        scope: { teamId: String(root.teamId), datasetId, collectionId },
        taskId: collectionId
      });
      expect(cancelRejected).toBe(false);
      releaseAfterCancelCheck.resolve();

      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 25_000 }
      );

      // 关键不变量：只解析了 1 次，精确落库 1200 条（无重复无丢失），暂存表清空
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(usageSpy).toHaveBeenCalledTimes(0);
      const docs = await findDatasetDataDocs({ collectionId });
      expect(docs).toHaveLength(1200);
      const chunkIndexes = new Set(docs.map((doc) => doc.chunkIndex));
      expect(chunkIndexes.size).toBe(1200);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId }
        })
      ).toBe(0);
    } finally {
      releaseAfterCancelCheck.resolve();
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 35_000);

  it('finishes promoting a committed batch uninterrupted even when team quota pause triggers concurrently', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId: promotingColId } = await createCollection('promoting.csv');
      const { collectionId: pausedColId } = await createCollection('quota-full.csv');

      // 为 promotingColId 预置已提交的 600 条暂存数据（2 页）
      const parseRunId = 'quota-immune-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(600).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: promotingColId,
          parseRunId,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId: promotingColId, runId: 'seed-run' });
      await colRepo.commitTrainingParseStaging({
        collectionId: promotingColId,
        runId: 'seed-run',
        parseRunId,
        stagedCount: 600
      });

      // 模拟团队容量与积分同时耗尽：pausedColId 在入口触发团队级 paused_capacity，但 promotingColId 仍须完成全部 600 条搬运
      vi.spyOn(teamLimit, 'checkDatasetIndexLimit').mockRejectedValue(
        TeamErrEnum.datasetSizeNotEnough
      );
      vi.spyOn(teamLimit, 'checkTeamAIPoints').mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

      await enqueueDatasetTrainingBatch({
        teamId: String(root.teamId),
        collectionIds: [pausedColId, promotingColId]
      });
      await initDatasetTrainingWorker();

      await vi.waitFor(
        async () => {
          const [promotingCol, pausedCol] = await Promise.all([
            colRepo.findById({ id: promotingColId, teamId: String(root.teamId) }),
            colRepo.findById({ id: pausedColId, teamId: String(root.teamId) })
          ]);
          expect(promotingCol?.training?.parse).toBeUndefined();
          expect(pausedCol?.training?.status).toBe('paused_capacity');
        },
        { timeout: 20_000 }
      );

      expect(await countDatasetDataDocs({ collectionId: promotingColId })).toBe(600);
      expect(
        (
          await stagingRepo.listBatchForPromotion({
            teamId: String(root.teamId),
            datasetId,
            collectionId: promotingColId,
            parseRunId,
            limit: 10
          })
        ).items
      ).toHaveLength(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

  it('finishes promoting a committed batch while a persisted trainingPause decision remains active', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('persisted-pause-promote.csv');

      const parseRunId = 'persisted-pause-promote-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(600).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId, runId: 'seed-run' });
      await colRepo.commitTrainingParseStaging({
        collectionId,
        runId: 'seed-run',
        parseRunId,
        stagedCount: 600
      });

      // 直接持久化团队暂停决定且不调用 drain 清除，确保整个搬运与末页 completeTrainingParse 提交期间暂停决定持续生效。
      const pausedAt = new Date();
      const pauseDecision = await pauseRepo.setTeamTrainingPause({
        teamId: String(root.teamId),
        status: 'paused_capacity',
        pausedAt
      });
      expect(pauseDecision).toEqual({ status: 'paused_capacity', pausedAt, version: 1 });

      mockGetVectors.mockClear();
      await enqueueDatasetTrainingBatch({
        teamId: String(root.teamId),
        collectionIds: [collectionId]
      });
      await initDatasetTrainingWorker();

      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
          // 等 Worker 释放 training.runId（processDatasetTraining finally），确保后续索引阶段已实际执行并结束。
          expect(col?.training?.runId).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      expect(await countDatasetDataDocs({ collectionId })).toBe(600);
      expect(
        await stagingRepo.countByParseRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId
        })
      ).toBe(0);
      // 已提交暂存转正不受暂停阻断，但暂停决定本身保持未清除，后续索引阶段仍被暂停守卫拦截。
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(root.teamId) })).toEqual(
        pauseDecision
      );
      expect(mockGetVectors).not.toHaveBeenCalled();
    } finally {
      await redis.close();
    }
  }, 25_000);

  it('rejects a new staging commit when a team pause decision is persisted before commit and preserves zero usage, staging and formal rows', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
    const usageTaskRepo = injectRepo(UsageTaskRepoToken);
    const pausedAt = new Date();
    let pauseInjected = false;
    let pauseDecision: Awaited<ReturnType<typeof pauseRepo.setTeamTrainingPause>> = null;
    let attemptedParseRunId: string | undefined;
    let commitCalls = 0;

    vi.spyOn(systemConstants, 'isProVersion').mockImplementation(() => true);
    const paragraphApiSpy = vi.spyOn(fastgptProApi, 'postCreateParagraphTitle').mockResolvedValue({
      resultText: '# Section 1\nParagraph source content for paused staging commit.',
      totalInputTokens: 10,
      totalOutputTokens: 20,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    });
    const settlementSpy = vi
      .spyOn(usageSubmit, 'enqueueUsageSettlement')
      .mockResolvedValue(undefined);

    repoHooks.onStagingCreateMany = async (orig, params) => {
      const inserted = await orig(params);
      if (!pauseInjected) {
        pauseInjected = true;
        pauseDecision = await pauseRepo.setTeamTrainingPause({
          teamId: String(params.items[0].teamId),
          status: 'paused_unpaid',
          pausedAt
        });
      }
      return inserted;
    };
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      commitCalls += 1;
      attemptedParseRunId = params.parseRunId;
      return orig(params);
    };
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'paused-new-staging.txt',
      rawText: 'Paragraph source content for paused staging commit.'
    });

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        chunkSettingMode: ChunkSettingModeEnum.custom,
        paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
      });
      const { collectionId } = await createCollection('paused-new-staging.txt');

      await initDatasetTrainingWorker();

      await vi.waitFor(
        async () => {
          expect(pauseInjected).toBe(true);
          expect(commitCalls).toBe(1);
          expect(attemptedParseRunId).toBeDefined();
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          // 等 Worker 退出并释放 training.runId，确保未提交暂存清理已执行完毕后再做只读断言。
          expect(col?.training?.runId).toBeUndefined();
        },
        { timeout: 15_000 }
      );

      expect(pauseDecision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
      expect(attemptedParseRunId).toBeDefined();
      if (!attemptedParseRunId) throw new Error('Expected attempted parseRunId');
      expect(paragraphApiSpy).toHaveBeenCalledTimes(1);
      const pendingUsage = await runInTransaction(
        (tx) => usageTaskRepo.readBatch(String(root.teamId), 10, tx),
        { repos: [UsageTaskRepoToken] }
      );
      expect(pendingUsage.events).toHaveLength(0);
      expect(settlementSpy).not.toHaveBeenCalled();
      expect(
        await stagingRepo.countByParseRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId: attemptedParseRunId
        })
      ).toBe(0);
      const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      expect(col?.training?.parse).toEqual({ status: 'active' });
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
      expect(await pauseRepo.findTeamTrainingPause({ teamId: String(root.teamId) })).toEqual(
        pauseDecision
      );
    } finally {
      await redis.close();
    }
  }, 25_000);

  it('refuses to complete parse when committed parseRunId has missing leading or trailing staged chunks (sequence gap / count mismatch)', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      // 场景 A（复现前序页被删仅剩尾页）：stagedCount=1200，但 seq 0..999 丢失、仅剩 seq 1000..1199
      const { collectionId: gapColId } = await createCollection('leading-gap.csv');
      const gapRunId = 'leading-gap-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(200).map((chunk, idx) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: gapColId,
          parseRunId: gapRunId,
          seq: 1000 + idx,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: 1000 + idx,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId: gapColId, runId: 'seed-gap' });
      await colRepo.commitTrainingParseStaging({
        collectionId: gapColId,
        runId: 'seed-gap',
        parseRunId: gapRunId,
        stagedCount: 1200
      });

      // 先同时种好场景 A（前序页缺失）与场景 B（尾页少行）的暂存数据和提交指针，再启动 Worker 避免 createCollection 抢跑
      const { collectionId: shortTailColId } = await createCollection('short-tail.csv');
      const shortRunId = 'short-tail-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(8).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: shortTailColId,
          parseRunId: shortRunId,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId: shortTailColId, runId: 'seed-tail' });
      await colRepo.commitTrainingParseStaging({
        collectionId: shortTailColId,
        runId: 'seed-tail',
        parseRunId: shortRunId,
        stagedCount: 10
      });

      const worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const gapCol = await colRepo.findById({ id: gapColId, teamId: String(root.teamId) });
            const tailCol = await colRepo.findById({
              id: shortTailColId,
              teamId: String(root.teamId)
            });
            expect(gapCol?.training?.parse?.status).toBe('error');
            expect(tailCol?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );
      } finally {
        await worker.close();
      }

      const gapColAfter = await colRepo.findById({ id: gapColId, teamId: String(root.teamId) });
      expect(gapColAfter?.training?.parse).toMatchObject({
        status: 'error',
        parseRunId: gapRunId,
        stagedCount: 1200
      });
      expect(gapColAfter?.training?.parse?.errorMsg).toMatch(/sequence gap/);
      expect(await countDatasetDataDocs({ collectionId: gapColId })).toBe(0);

      const tailColAfter = await colRepo.findById({
        id: shortTailColId,
        teamId: String(root.teamId)
      });
      expect(tailColAfter?.training?.parse).toMatchObject({
        status: 'error',
        parseRunId: shortRunId,
        stagedCount: 10
      });
      expect(tailColAfter?.training?.parse?.errorMsg).toMatch(/count mismatch/);
      expect(await countDatasetDataDocs({ collectionId: shortTailColId })).toBe(0);

      // 剩余暂存行应由 afterCommit 自动回收，且 retry 拒绝重解析、cancel 允许清除失败态
      await vi.waitFor(
        async () => {
          expect(
            await stagingRepo.countByParseRun({
              teamId: String(root.teamId),
              datasetId,
              collectionId: gapColId,
              parseRunId: gapRunId
            })
          ).toBe(0);
          expect(
            await stagingRepo.countByParseRun({
              teamId: String(root.teamId),
              datasetId,
              collectionId: shortTailColId,
              parseRunId: shortRunId
            })
          ).toBe(0);
        },
        { timeout: 10_000 }
      );
      await retryDocumentTrainingWork({
        scope: { teamId: String(root.teamId), datasetId, collectionId: gapColId },
        taskId: gapColId
      });
      expect(
        (await colRepo.findById({ id: gapColId, teamId: String(root.teamId) }))?.training?.parse
          ?.status
      ).toBe('error');
      expect(
        await cancelDocumentTrainingTask({
          scope: { teamId: String(root.teamId), datasetId, collectionId: gapColId },
          taskId: gapColId
        })
      ).toBe(true);
      expect(
        (await colRepo.findById({ id: gapColId, teamId: String(root.teamId) }))?.training?.parse
      ).toBeUndefined();
    } finally {
      await redis.close();
    }
  }, 30_000);

  it('completes end-to-end promotion and vector indexing through detail status ready', async () => {
    const redis = await openTrainingQueue(redisUrl);
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'e2e-ready.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(8), rawTextLength: 160 }
    });

    try {
      const { createCollection, detail } = await createStagingTestContext();
      const { collectionId } = await createCollection('e2e-ready.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          expect(await detail(collectionId)).toMatchObject({
            code: 200,
            data: {
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
        },
        { timeout: 15_000 }
      );

      const docs = await findDatasetDataDocs({ collectionId });
      expect(docs).toHaveLength(8);
      expect(docs.every((doc) => doc.indexStatus === undefined)).toBe(true);
    } finally {
      await redis.close();
    }
  }, 20_000);

  it('preserves committed staging chunks on commit outcome-unknown + primary readback failure and promotes on retry', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'double-fault.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(3), rawTextLength: 60 }
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    // 复现双故障：真实提交后应答丢失 + 首次主库回查抛普通连接错误，不得触发未提交清理
    let injectedCommitUnknown = false;
    let injectedReadbackError = false;
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      const committed = await orig(params);
      if (!injectedCommitUnknown) {
        injectedCommitUnknown = true;
        repoHooks.onAfterRunInTransactionCommit = () => {
          repoHooks.onAfterRunInTransactionCommit = undefined;
          throw new DbTransactionOutcomeUnknownError(new Error('Simulated commit ack lost'));
        };
      }
      return committed;
    };
    repoHooks.onFindActiveTrainingParseState = async (orig, params) => {
      if (injectedCommitUnknown && !injectedReadbackError) {
        injectedReadbackError = true;
        throw new Error('Simulated primary socket reset during readback');
      }
      return orig(params);
    };

    try {
      const { root, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('double-fault.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 25_000 }
      );

      expect(injectedCommitUnknown).toBe(true);
      expect(injectedReadbackError).toBe(true);
      const docs = await findDatasetDataDocs({ collectionId });
      expect(docs).toHaveLength(3);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 30_000);

  it('atomically persists AI paragraph usage in usage_tasks with parseRunId across rollback, commit outcome-unknown, takeover, and mid-promotion crash', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const usageTaskRepo = injectRepo(UsageTaskRepoToken);

    let proEnabled = true;
    vi.spyOn(systemConstants, 'isProVersion').mockImplementation(() => proEnabled);
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'ai-paragraph.txt',
      rawText: 'Paragraph source content for AI paragraph chunking.'
    });
    const paragraphApiSpy = vi.spyOn(fastgptProApi, 'postCreateParagraphTitle').mockResolvedValue({
      resultText: '# Section 1\nParagraph source content for AI paragraph chunking.',
      totalInputTokens: 10,
      totalOutputTokens: 20,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    });
    vi.spyOn(usageSubmit, 'enqueueUsageSettlement').mockResolvedValue(undefined);
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    // 1) 第 1 次提交事务内 usage_tasks.register 失败 -> parseRunId 与用量事件同事务回滚，不留脏指针；
    // 2) 第 2 次提交事务成功落盘 parseRunId + usage_tasks 后触发 DbTransactionOutcomeUnknownError + 回查失败
    //    （并模拟停机期间 isProVersion 降为 false），由新 run 接管续跑且不再重复解析或重复登记；
    // 3) 搬运中途崩溃后重试，最终 usage_tasks 仍精确仅 1 条待结算 AI 分段用量，分块完整转正。
    let registerCalls = 0;
    let injectedCommitUnknown = false;
    let injectedReadbackError = false;
    let injectedMidCrash = false;

    repoHooks.onUsageTaskRegister = async (orig, ...args) => {
      registerCalls += 1;
      if (registerCalls === 1) {
        throw new Error('Simulated usage_tasks write failure inside staging commit tx');
      }
      return orig(...args);
    };
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      const committed = await orig(params);
      if (registerCalls >= 1 && !injectedCommitUnknown) {
        // 第 2 次进入提交事务（registerCalls === 1 会在 register 处回滚，下一次 commit 后触发 outcome-unknown）
        repoHooks.onAfterRunInTransactionCommit = () => {
          repoHooks.onAfterRunInTransactionCommit = undefined;
          injectedCommitUnknown = true;
          proEnabled = false;
          throw new DbTransactionOutcomeUnknownError(new Error('Simulated commit ack lost'));
        };
      }
      return committed;
    };
    repoHooks.onFindActiveTrainingParseState = async (orig, params) => {
      if (injectedCommitUnknown && !injectedReadbackError) {
        injectedReadbackError = true;
        throw new Error('Force retry run takeover');
      }
      return orig(params);
    };
    repoHooks.onStagingDeleteByIds = async (orig, params) => {
      if (!injectedMidCrash) {
        injectedMidCrash = true;
        throw new Error('Crash mid-promotion to verify zero duplicate usage_tasks');
      }
      return orig(params);
    };

    try {
      const { root, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        chunkSettingMode: ChunkSettingModeEnum.custom,
        paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
      });
      const { collectionId } = await createCollection('ai-paragraph.txt');

      const worker = await initDatasetTrainingWorker();
      worker.on('failed', (job) => {
        if (job && job.attemptsMade >= (job.opts.attempts ?? 3)) {
          void enqueueDatasetTrainingBatch({
            teamId: String(root.teamId),
            collectionIds: [collectionId]
          });
        }
      });
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 30_000 }
      );

      // 第 1 次提交在 usage_tasks.register 处回滚后重试解析 1 次，提交成功后绝不再重复解析或重复登记
      expect(paragraphApiSpy).toHaveBeenCalledTimes(2);
      expect(registerCalls).toBe(2);
      const pendingBatch = await runInTransaction(
        (tx) => usageTaskRepo.readBatch(String(root.teamId), 10, tx),
        { repos: [UsageTaskRepoToken] }
      );
      expect(pendingBatch.events).toHaveLength(1);
      expect(pendingBatch.events[0]).toMatchObject({
        teamId: String(root.teamId),
        detailMode: 'aggregate',
        items: [
          expect.objectContaining({
            itemType: UsageItemTypeEnum.training_paragraph,
            inputTokens: 10,
            outputTokens: 20
          })
        ]
      });
      expect(await countDatasetDataDocs({ collectionId })).toBeGreaterThanOrEqual(1);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 35_000);

  it('wakes usage settlement when commit outcome-unknown is confirmed on primary', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const usageTaskRepo = injectRepo(UsageTaskRepoToken);

    vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(true);
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'ai-paragraph-wakeup.txt',
      rawText: 'Paragraph content for wakeup confirmation.'
    });
    vi.spyOn(fastgptProApi, 'postCreateParagraphTitle').mockResolvedValue({
      resultText: '# Section 1\nParagraph content for wakeup confirmation.',
      totalInputTokens: 15,
      totalOutputTokens: 25,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    });
    const enqueueSettlementSpy = vi
      .spyOn(usageSubmit, 'enqueueUsageSettlement')
      .mockResolvedValue(undefined);
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    let injectedCommitUnknown = false;
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      const committed = await orig(params);
      if (!injectedCommitUnknown) {
        injectedCommitUnknown = true;
        repoHooks.onAfterRunInTransactionCommit = () => {
          repoHooks.onAfterRunInTransactionCommit = undefined;
          // 清除实际 afterCommit 触发的记录，确保下方断言严格验证 outcome-unknown 确认提交后的显式补唤醒。
          enqueueSettlementSpy.mockClear();
          throw new DbTransactionOutcomeUnknownError(new Error('Simulated commit ack lost'));
        };
      }
      return committed;
    };

    try {
      const { root, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        chunkSettingMode: ChunkSettingModeEnum.custom,
        paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
      });
      const { collectionId } = await createCollection('ai-paragraph-wakeup.txt');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      expect(enqueueSettlementSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSettlementSpy).toHaveBeenCalledWith(String(root.teamId));
      const pendingBatch = await runInTransaction(
        (tx) => usageTaskRepo.readBatch(String(root.teamId), 10, tx),
        { repos: [UsageTaskRepoToken] }
      );
      expect(pendingBatch.events).toHaveLength(1);
      expect(await countDatasetDataDocs({ collectionId })).toBeGreaterThanOrEqual(1);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 30_000);

  it('refuses to complete parse when committed parseRunId has missing staged chunks', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('missing-staging.csv');

      const parseRunId = 'missing-staging-run';
      await colRepo.claimTrainingRun({ collectionId, runId: 'seed-run' });
      await colRepo.commitTrainingParseStaging({
        collectionId,
        runId: 'seed-run',
        parseRunId,
        stagedCount: 10
      });

      const worker = await initDatasetTrainingWorker();
      try {
        await enqueueDatasetTrainingBatch({
          teamId: String(root.teamId),
          collectionIds: [collectionId]
        });

        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
            expect(col?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );
      } finally {
        await worker.close();
      }

      const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      expect(col?.training?.parse).toMatchObject({
        status: 'error',
        parseRunId
      });
      expect(col?.training?.parse?.errorMsg).toMatch(/Committed staged parse chunks missing/);
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

  const stageManualRetraining = async () => {
    const { root, dataset, datasetId } = await createStagingTestContext();
    const teamId = String(root.teamId);
    const rawText = 'Same link content';
    const { collectionId } = await createCollectionAndInsertData({
      dataset: DatasetSchema.parse(dataset),
      rawText,
      createCollectionParams: {
        teamId,
        datasetId,
        tmbId: String(root.tmbId),
        type: DatasetCollectionTypeEnum.link,
        name: 'retrain-link',
        rawLink: 'https://example.com/retrain',
        trainingType: DatasetCollectionDataProcessModeEnum.chunk,
        chunkSettingMode: ChunkSettingModeEnum.custom,
        chunkSize: 900
      }
    });
    const find = () =>
      injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId });
    const [old] = await findDatasetDataDocs({ collectionId });
    const response = await Call(reTrainingHandler, {
      auth: root,
      body: { collectionId, chunkSettingMode: ChunkSettingModeEnum.custom, chunkSize: 500 }
    });
    expect(response.data.collectionId).toBe(collectionId);
    return { dataset, datasetId, teamId, collectionId, rawText, old, find };
  };

  it('rejects an unsupported stored retrain mode before reading the source and allows cancellation', async () => {
    const redis = await openTrainingQueue(redisUrl);
    try {
      const { teamId, datasetId, collectionId, old, find } = await stageManualRetraining();
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(collectionId) },
          { $set: { 'training.parse.retrainSettings.chunkSplitMode': 'future_unknown_mode' } }
        );
      const source = vi.spyOn(datasetRead, 'readDatasetSourceRawText');
      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          expect((await find())?.training?.parse).toMatchObject({
            status: 'error',
            errorMsg: 'dataset:retrain_invalid_settings'
          });
        },
        { timeout: 10000 }
      );
      expect(source).not.toHaveBeenCalled();
      expect(
        await cancelDocumentTrainingTask({
          scope: { teamId, datasetId, collectionId },
          taskId: collectionId
        })
      ).toBe(true);
      const doc = await find();
      expect(doc?.training?.parse).toBeUndefined();
      expect(doc?.chunkSize).toBe(900);
      expect(await findDatasetDataDocs({ collectionId })).toMatchObject([
        { _id: old._id, q: old.q }
      ]);
    } finally {
      await redis.close();
    }
  }, 20000);

  it('keeps old chunks and settings on failed retraining, then retries the same content in place', async () => {
    const redis = await openTrainingQueue(redisUrl);
    try {
      const { dataset, datasetId, teamId, collectionId, rawText, old, find } =
        await stageManualRetraining();
      const source = vi
        .spyOn(datasetRead, 'readDatasetSourceRawText')
        .mockRejectedValue(new Error('Source unavailable'));
      // 定时同步读到相同正文，不能按 sameRaw 撤销手动重训。
      await expect(
        syncCollection(
          { ...(await find())!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText } }
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          expect((await find())?.training?.parse?.status).toBe('error');
        },
        { timeout: 10000 }
      );
      expect(await find()).toMatchObject({
        chunkSize: 900,
        training: { parse: { retrainSettings: { chunkSize: 500 } } }
      });
      expect(await findDatasetDataDocs({ collectionId })).toMatchObject([
        { _id: old._id, q: old.q }
      ]);
      source.mockResolvedValue({ rawText, title: 'retrain-link' });
      await retryDocumentTrainingWork({ scope: { teamId, datasetId, collectionId } });
      await vi.waitFor(
        async () => {
          const doc = await find();
          expect(doc?.chunkSize).toBe(500);
          expect(doc?.training?.parse).toBeUndefined();
        },
        { timeout: 10000 }
      );
      const chunks = await findDatasetDataDocs({ collectionId });
      expect(chunks).toHaveLength(1);
      expect(chunks[0].q).toBe(old.q);
      expect(String(chunks[0]._id)).not.toBe(String(old._id));
    } finally {
      await redis.close();
    }
  }, 25000);

  it('syncCollection updates collection in place via staging -> clearing -> promoting, preserves old data on quota failure, and retries without re-fetching remote source', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      // 先创建带正式分块与源文哈希的旧链接集合
      const v1Text = 'Original link body version 1';
      const initial = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: v1Text,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'sync-doc',
          rawLink: 'https://sync.example.com/doc',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      const oldCollection = await colRepo.findById({
        id: initial.collectionId,
        teamId: String(root.teamId)
      });
      expect(oldCollection?.hashRawText).toBe(hashStr(v1Text));
      expect(await countDatasetDataDocs({ collectionId: initial.collectionId })).toBe(1);

      // 1) 发起同步：原地激活 training.parse（不删旧集合、不改 collectionId），正文落临时 S3
      const v2Text = 'Updated link body version 2';
      const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: 'sync-doc-v2',
        rawText: v2Text
      });
      const syncResult = await syncCollection({
        ...oldCollection!,
        dataset: DatasetSchema.parse(dataset)
      });
      expect(syncResult).toBe(DatasetCollectionSyncResultEnum.success);
      const readCountAfterSync = readSpy.mock.calls.length;

      const collectionsAfterSync = await colRepo.listByDataset({
        teamId: String(root.teamId),
        datasetId
      });
      expect(collectionsAfterSync.map((item) => String(item._id))).toEqual([initial.collectionId]);
      const armedCol = await colRepo.findById({
        id: initial.collectionId,
        teamId: String(root.teamId)
      });
      expect(armedCol?.hashRawText).toBe(hashStr(v1Text));
      expect(armedCol?.training?.parse).toEqual({
        status: 'active',
        rawTextS3Key: expect.stringMatching(new RegExp(`^dataset/${datasetId}/`)),
        pendingName: 'sync-doc-v2',
        clearBeforePromote: true
      });
      const rawTextS3Key = armedCol!.training!.parse!.rawTextS3Key!;

      // 2) Worker 暂存前容量校验失败：标记 parse error，但保留 rawTextS3Key/pendingName/clearBeforePromote，旧分块与旧 hashRawText 100% 完好
      const limitFailSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockRejectedValue(TeamErrEnum.datasetSizeNotEnough);
      readSpy.mockRejectedValue(new Error('Remote source unavailable during worker stage/retry'));

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: initial.collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse?.status).toBe('error');
        },
        { timeout: 15_000 }
      );
      const failedCol = await colRepo.findById({
        id: initial.collectionId,
        teamId: String(root.teamId)
      });
      expect(failedCol?.training?.parse).toMatchObject({
        status: 'error',
        rawTextS3Key,
        pendingName: 'sync-doc-v2',
        clearBeforePromote: true
      });
      expect(failedCol?.hashRawText).toBe(hashStr(v1Text));
      const preservedV1Docs = await findDatasetDataDocs({ collectionId: initial.collectionId });
      expect(preservedV1Docs).toHaveLength(1);
      expect(preservedV1Docs[0].q).toContain('Original link body version 1');

      // 3) 恢复容量并重试（远端源站仍宕机）：直接读取临时 S3，零次额外回源抓取，完成 clearing -> promoting，原地更新 name/hashRawText
      limitFailSpy.mockRestore();
      await retryDocumentTrainingWork({
        scope: {
          teamId: String(root.teamId),
          datasetId,
          collectionId: initial.collectionId
        }
      });

      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: initial.collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      expect(readSpy).toHaveBeenCalledTimes(readCountAfterSync);
      const latestCol = await colRepo.findById({
        id: initial.collectionId,
        teamId: String(root.teamId)
      });
      expect(latestCol?.name).toBe('sync-doc-v2');
      expect(latestCol?.hashRawText).toBe(hashStr(v2Text));
      const promotedDocs = await findDatasetDataDocs({ collectionId: initial.collectionId });
      expect(promotedDocs).toHaveLength(1);
      expect(promotedDocs[0].q).toContain('Updated link body version 2');
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId: initial.collectionId }
        })
      ).toBe(0);

      // 4) 源站恢复后同源再次同步必须返回 sameRaw，不重复重建
      readSpy.mockResolvedValue({ title: 'sync-doc-v2', rawText: v2Text });
      expect(await syncCollection({ ...latestCol!, dataset: DatasetSchema.parse(dataset) })).toBe(
        DatasetCollectionSyncResultEnum.sameRaw
      );
    } finally {
      await redis.close();
    }
  }, 35_000);

  it('AI paragraph rewrite persists source hashRawText so repeated syncCollection returns sameRaw without rebuilding', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const usageTaskRepo = injectRepo(UsageTaskRepoToken);

    const sourceBody = 'Unheaded source article body for AI paragraph title generation.';
    vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(true);
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'ai-link-article',
      rawText: sourceBody
    });
    const paragraphApiSpy = vi.spyOn(fastgptProApi, 'postCreateParagraphTitle').mockResolvedValue({
      resultText: `# Generated Section\n${sourceBody}`,
      totalInputTokens: 12,
      totalOutputTokens: 18,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      const created = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'ai-link-article',
          rawLink: 'https://sync.example.com/ai-article',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkSettingMode: ChunkSettingModeEnum.custom,
          paragraphChunkAIMode: ParagraphChunkAIModeEnum.force
        }
      });

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: created.collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      const parsedCol = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      // hashRawText 必须记录源文哈希而非 AI 改写后的 resultText 哈希
      expect(parsedCol?.hashRawText).toBe(hashStr(sourceBody));
      expect(parsedCol?.hashRawText).not.toBe(hashStr(`# Generated Section\n${sourceBody}`));
      expect(paragraphApiSpy).toHaveBeenCalledTimes(1);

      const pendingUsage = await runInTransaction(
        (tx) => usageTaskRepo.readBatch(String(root.teamId), 10, tx),
        { repos: [UsageTaskRepoToken] }
      );
      expect(pendingUsage.events).toHaveLength(1);

      // 同源连续同步两次均直接命中 sameRaw，不新建集合、不重复调用 AI 分段与计费
      expect(await syncCollection({ ...parsedCol!, dataset: DatasetSchema.parse(dataset) })).toBe(
        DatasetCollectionSyncResultEnum.sameRaw
      );
      expect(await syncCollection({ ...parsedCol!, dataset: DatasetSchema.parse(dataset) })).toBe(
        DatasetCollectionSyncResultEnum.sameRaw
      );
      expect(paragraphApiSpy).toHaveBeenCalledTimes(1);
      const afterCols = await colRepo.listByDataset({
        teamId: String(root.teamId),
        datasetId
      });
      expect(afterCols.map((item) => String(item._id))).toEqual([created.collectionId]);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 30_000);

  it('verifies legacy v4.18.3 claim filter matches active asyncStaging parse before drain and matches zero after cutover drain', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      const created = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Crawler page body for cutover drain verification.',
        asyncStaging: true,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'cutover-handoff-page',
          rawLink: 'https://crawler.example.com/cutover',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });

      const rawCollections = connectionMongo.connection.db!.collection('dataset_collections');
      const legacyClaimFilter = {
        _id: new Types.ObjectId(created.collectionId),
        'training.status': 'active',
        'training.parse.status': 'active'
      };
      // 排空前：v4.18.3 旧版领取条件会命中该待解析集合，印证必须按「先停旧消费端再起新生产端」与「回滚先排空」顺序切换
      expect(await rawCollections.countDocuments(legacyClaimFilter)).toBe(1);
      const beforeDrain = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      expect(beforeDrain?.training?.parse?.rawTextS3Key).toBeTruthy();

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: created.collectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      // 新版 Worker 排空后：旧版领取条件、parseRunId / rawTextS3Key 残留与暂存表均归零，可安全切换回旧版镜像
      expect(await rawCollections.countDocuments(legacyClaimFilter)).toBe(0);
      expect(
        await rawCollections.countDocuments({
          _id: new Types.ObjectId(created.collectionId),
          'training.parse': { $exists: true }
        })
      ).toBe(0);
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId: created.collectionId }
        })
      ).toBe(0);
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBe(1);
    } finally {
      await redis.close();
    }
  }, 30_000);

  it('runs multi-batch clearing (>500 docs + vectors + QA), blocks concurrent pushData/insertData/sync with 409, recovers from mid-clearing crash, and unlocks writes before promotion', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });
      const initial = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Old single chunk v1',
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'large-clearing-doc',
          rawLink: 'https://sync.example.com/large-clearing',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      const collectionId = initial.collectionId;

      // 额外灌入 599 条带向量索引的旧正式分块（共 600 条 > 单批 500 上限）及 4 条旧 QA 原文
      await insertDatasetDataDocs(
        Array.from({ length: 599 }, (_, idx) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          q: `Old chunk #${idx}`,
          a: '',
          chunkIndex: idx + 1,
          indexes: [
            {
              type: DatasetDataIndexTypeEnum.default,
              dataId: `old-vec-${idx}`,
              text: `Old chunk #${idx}`
            }
          ]
        }))
      );
      await datasetQaTrainingService.createMany({
        items: Array.from({ length: 4 }, (_, idx) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          q: `Old QA source #${idx}`,
          chunkIndex: idx,
          status: 'active' as const
        }))
      });
      expect(await countDatasetDataDocs({ collectionId })).toBe(600);

      // 种好已提交暂存批次（clearBeforePromote=true, stagedCount=6）再启动 Worker
      const parseRunId = 'clearing-crash-recovery-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(6).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId,
          seq,
          q: `Fresh V2 #${seq}`,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt: new Date()
        }))
      });
      expect(
        await colRepo.bumpOrInitializeTraining({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          mode: {
            kind: 'bump',
            resume: true,
            activateParse: true,
            parsePayload: { clearBeforePromote: true }
          }
        })
      ).toBe(true);
      await colRepo.claimTrainingRun({ collectionId, runId: 'seed-clearing-run' });
      expect(
        await colRepo.commitTrainingParseStaging({
          collectionId,
          runId: 'seed-clearing-run',
          parseRunId,
          stagedCount: 6
        })
      ).toBe(true);

      // clearing 期间并发写入（pushData / insertData / syncCollection）必须被 409 拒绝（前置快速拦截不触发向量计算）
      mockGetVectors.mockClear();
      const pushDuringClear = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Concurrent write during clearing' }]
        }
      });
      expect(isApiHttpError(pushDuringClear.error)).toBe(true);
      expect(pushDuringClear.error).toMatchObject({ statusCode: 409 });

      const insertDuringClear = await Call(insertDataHandler, {
        auth: root,
        body: {
          collectionId,
          q: 'Concurrent single insert during clearing'
        }
      });
      expect(isApiHttpError(insertDuringClear.error)).toBe(true);
      expect(insertDuringClear.error).toMatchObject({ statusCode: 409 });
      expect(mockGetVectors).not.toHaveBeenCalled();

      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: 'large-clearing-doc',
        rawText: 'Concurrent V3 during clearing'
      });
      const colSnapshot = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      await expect(
        syncCollection({ ...colSnapshot!, dataset: DatasetSchema.parse(dataset) })
      ).rejects.toMatchObject({ statusCode: 409 });

      // 注入尾批（100 条）旧分块删除失败（第 1 批 500 条已删，剩余 100 条时模拟 Worker 崩溃），避免冷库事务重试第 1 批时误触发故障
      let tailBatchFaultInjected = false;
      const midCrashObserved = Promise.withResolvers<void>();
      const allowRetry = Promise.withResolvers<void>();
      repoHooks.onDatasetDataDeleteByIds = async (orig, params) => {
        if (params.collectionId === collectionId && params.ids.length === 100) {
          if (!tailBatchFaultInjected) {
            tailBatchFaultInjected = true;
            midCrashObserved.resolve();
            throw new Error('Simulated crash during clearing batch 2');
          }
          await allowRetry.promise;
        }
        return orig(params);
      };

      await enqueueDatasetTrainingBatch({
        teamId: String(root.teamId),
        collectionIds: [collectionId]
      });
      mockVectorDelete.mockClear();
      await initDatasetTrainingWorker();
      await midCrashObserved.promise;

      // 崩溃后：已删 500 条旧分块、剩余 100 条旧分块、clearBeforePromote 仍为 true、新 V2 分块尚未提前转正
      await vi.waitFor(async () => {
        expect(await countDatasetDataDocs({ collectionId })).toBe(100);
      });
      const midState = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      expect(midState?.training?.parse).toMatchObject({
        status: 'active',
        parseRunId,
        clearBeforePromote: true
      });
      expect(
        await countStagedChunksForRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId
        })
      ).toBe(6);

      // 放行重试：清空剩余 100 条旧分块、关闭 clearBeforePromote、全量转正 6 条 V2 分块并触发旧向量删除
      allowRetry.resolve();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 25_000 }
      );

      expect(
        await datasetQaTrainingService.count({
          teamId: String(root.teamId),
          datasetId,
          collectionId
        })
      ).toBe(0);
      const finalDocs = await findDatasetDataDocs({ collectionId });
      expect(finalDocs).toHaveLength(6);
      expect(finalDocs.map((doc) => doc.q).sort()).toEqual(
        Array.from({ length: 6 }, (_, seq) => `Fresh V2 #${seq}`).sort()
      );
      expect(mockVectorDelete).toHaveBeenCalled();

      // clearing 结束后并发写入立即恢复正常
      limitSpy.mockRestore();
      const pushAfterClear = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Post-clearing manual chunk' }]
        }
      });
      expect(pushAfterClear.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId })).toBe(7);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 45_000);

  it('clears old chunks when syncCollection produces zero chunks and cleans up temp rawTextS3Key on cancellation and retraining', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      // 1) 同步为 0 分块：仍走 commit(stagedCount=0) -> clearing 清空旧分块 -> finishTrainingParseClearing(completeParse=true)
      const colEmptySync = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Initial v1 body to be cleared by empty sync',
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'empty-sync-doc',
          rawLink: 'https://sync.example.com/empty-sync',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      expect(await countDatasetDataDocs({ collectionId: colEmptySync.collectionId })).toBe(1);
      const emptySyncOldCol = await colRepo.findById({
        id: colEmptySync.collectionId,
        teamId: String(root.teamId)
      });
      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValueOnce({
        title: 'empty-sync-doc',
        rawText: '   '
      });
      vi.spyOn(datasetRead, 'rawText2Chunks').mockResolvedValueOnce([]);

      expect(
        await syncCollection({ ...emptySyncOldCol!, dataset: DatasetSchema.parse(dataset) })
      ).toBe(DatasetCollectionSyncResultEnum.success);

      const worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: colEmptySync.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training?.parse).toBeUndefined();
          },
          { timeout: 20_000 }
        );
      } finally {
        await worker.close();
      }
      expect(await countDatasetDataDocs({ collectionId: colEmptySync.collectionId })).toBe(0);

      // 2) 未提交的同步任务被取消：调度回收临时 rawTextS3Key，旧分块完好保留
      const colCancel = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Initial body before cancelled sync',
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'cancel-sync-doc',
          rawLink: 'https://sync.example.com/cancel-sync',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      const cancelOldCol = await colRepo.findById({
        id: colCancel.collectionId,
        teamId: String(root.teamId)
      });
      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValueOnce({
        title: 'cancel-sync-doc',
        rawText: 'Updated body whose parse will be cancelled'
      });
      expect(
        await syncCollection({ ...cancelOldCol!, dataset: DatasetSchema.parse(dataset) })
      ).toBe(DatasetCollectionSyncResultEnum.success);
      const armedCancelCol = await colRepo.findById({
        id: colCancel.collectionId,
        teamId: String(root.teamId)
      });
      const cancelKey = armedCancelCol!.training!.parse!.rawTextS3Key!;
      expect(cancelKey).toBeTruthy();

      const scheduleDelSpy = vi.spyOn(s3Utils, 'scheduleS3Deletion');
      expect(
        await cancelDocumentTrainingTask({
          scope: {
            teamId: String(root.teamId),
            datasetId,
            collectionId: colCancel.collectionId
          },
          taskId: colCancel.collectionId
        })
      ).toBe(true);
      expect(scheduleDelSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bucketName: 'private',
          key: cancelKey,
          delayMs: 0
        })
      );
      expect(await countDatasetDataDocs({ collectionId: colCancel.collectionId })).toBe(1);

      // 手动重训接管尚未提交的同步任务，回收预取正文，保留原集合和旧分块。
      const collectionId = colCancel.collectionId;
      await syncCollection(
        { ...cancelOldCol!, dataset: DatasetSchema.parse(dataset) },
        { prefetchedSource: { rawText: 'Pending body before manual retraining' } }
      );
      const find = () => colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      const pendingKey = (await find())?.training?.parse?.rawTextS3Key;
      expect(pendingKey).toBeTruthy();
      scheduleDelSpy.mockClear();
      const retrain = await Call(reTrainingHandler, { auth: root, body: { collectionId } });
      expect(retrain.code).toBe(200);
      expect((await find())?.training?.parse?.rawTextS3Key).toBeUndefined();
      expect(await countDatasetDataDocs({ collectionId })).toBe(1);
      expect(scheduleDelSpy).toHaveBeenCalledWith(
        expect.objectContaining({ bucketName: 'private', key: pendingKey, delayMs: 0 })
      );
    } finally {
      await redis.close();
    }
  }, 35_000);

  it('blocks pushData/insertData/insertImages across the entire clearBeforePromote window (queued, failed-awaiting-retry) and unlocks on cancel while allowing writes on normal new parses', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      // 1) 普通新建异步解析（无 clearBeforePromote）：排队期间仍允许并发 pushData / insertData
      const normalNew = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Fresh page pending normal parse',
        asyncStaging: true,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'normal-new-parse-doc',
          rawLink: 'https://site.example.com/normal-new'
        }
      });
      const pushOnNormal = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: normalNew.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Concurrent append on normal new parse' }]
        }
      });
      expect(pushOnNormal.code).toBe(200);
      const insertOnNormal = await Call(insertDataHandler, {
        auth: root,
        body: {
          collectionId: normalNew.collectionId,
          q: 'Direct insert on normal new parse'
        }
      });
      expect(insertOnNormal.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId: normalNew.collectionId })).toBe(2);
      // 收尾普通新建解析，避免其后续在团队配额失败时触发全队暂停干扰下方同步失败验证
      await cancelDocumentTrainingTask({
        scope: { teamId: String(root.teamId), datasetId, collectionId: normalNew.collectionId },
        taskId: normalNew.collectionId
      });

      // 2) 原地同步返回 success 后、Worker 尚未领取（无 parseRunId）：必须立即以 409 拒绝新增/编辑/删除/索引写入，防止修改在随后清旧中被吞掉
      const syncTarget = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Sync target initial V1 chunk',
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'sync-window-doc',
          rawLink: 'https://site.example.com/sync-window',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      // 追加一条已就绪（非待索引）的正式分块并附带自定义索引，确保后续编辑/索引请求绕过 dataNotIndexed，真正命中同步 409 写锁
      const seedIndexedRes = await Call(insertDataHandler, {
        auth: root,
        body: {
          collectionId: syncTarget.collectionId,
          q: 'Indexed formal chunk before sync',
          a: 'Initial answer',
          indexes: [
            { type: DatasetDataIndexTypeEnum.custom, text: 'Seed custom index before sync' }
          ]
        }
      });
      expect(seedIndexedRes.code).toBe(200);
      const seedIndexedDataId = seedIndexedRes.data.dataIds[0] as string;
      expect(await countDatasetDataDocs({ collectionId: syncTarget.collectionId })).toBe(2);
      const v1Col = await colRepo.findById({
        id: syncTarget.collectionId,
        teamId: String(root.teamId)
      });
      expect(
        await syncCollection(
          { ...v1Col!, dataset: DatasetSchema.parse(dataset) },
          {
            prefetchedSource: {
              rawText: 'Sync target V2 replacement body',
              title: 'sync-window-v2'
            }
          }
        )
      ).toBe(DatasetCollectionSyncResultEnum.success);

      const assertAllChunkWritesBlockedWith409 = async (targetDataId?: string) => {
        mockGetVectors.mockClear();
        const pushRes = await Call(pushHandler, {
          auth: root,
          body: {
            collectionId: syncTarget.collectionId,
            trainingType: DatasetCollectionDataProcessModeEnum.chunk,
            data: [{ q: 'Should be rejected during pending sync' }]
          }
        });
        expect(isApiHttpError(pushRes.error)).toBe(true);
        expect(pushRes.error).toMatchObject({ statusCode: 409 });

        const insertRes = await Call(insertDataHandler, {
          auth: root,
          body: {
            collectionId: syncTarget.collectionId,
            q: 'Should also be rejected during pending sync'
          }
        });
        expect(isApiHttpError(insertRes.error)).toBe(true);
        expect(insertRes.error).toMatchObject({ statusCode: 409 });

        const existingDocs = await findDatasetDataDocs({ collectionId: syncTarget.collectionId });
        const existingDoc =
          (targetDataId
            ? existingDocs.find((doc) => String(doc._id) === targetDataId)
            : undefined) ?? existingDocs[0];
        const existingCustomIndex = existingDoc.indexes.find(
          (item) => item.type === DatasetDataIndexTypeEnum.custom
        );

        // API 入口层（authDatasetData assertWritable=true）拦截全部编辑/删除/自定义索引变更并返回 409
        const cancelChunk = await Call(deleteTrainingDataHandler, {
          auth: root,
          body: { collectionId: syncTarget.collectionId, dataId: String(existingDoc._id) }
        });
        expect(cancelChunk.error).toMatchObject({ statusCode: 409 });

        const updateContentRes = await Call(updateDataHandler, {
          auth: root,
          body: { dataId: String(existingDoc._id), q: 'Blocked content edit during sync' }
        });
        expect(isApiHttpError(updateContentRes.error)).toBe(true);
        expect(updateContentRes.error).toMatchObject({ statusCode: 409 });

        const updateWithIndexesRes = await Call(updateDataHandler, {
          auth: root,
          body: {
            dataId: String(existingDoc._id),
            q: 'Blocked content+indexes edit during sync',
            indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'Blocked index payload' }]
          }
        });
        expect(isApiHttpError(updateWithIndexesRes.error)).toBe(true);
        expect(updateWithIndexesRes.error).toMatchObject({ statusCode: 409 });

        const createIndexRes = await Call(indexCreateHandler, {
          auth: root,
          body: {
            dataId: String(existingDoc._id),
            type: DatasetDataIndexTypeEnum.custom,
            text: 'Blocked new custom index'
          }
        });
        expect(isApiHttpError(createIndexRes.error)).toBe(true);
        expect(createIndexRes.error).toMatchObject({ statusCode: 409 });

        if (existingCustomIndex) {
          const updateIndexRes = await Call(indexUpdateHandler, {
            auth: root,
            body: {
              dataId: String(existingDoc._id),
              indexDataId: existingCustomIndex.dataId,
              type: DatasetDataIndexTypeEnum.custom,
              text: 'Blocked updated custom index'
            }
          });
          expect(isApiHttpError(updateIndexRes.error)).toBe(true);
          expect(updateIndexRes.error).toMatchObject({ statusCode: 409 });

          const deleteIndexRes = await Call(indexDeleteHandler, {
            auth: root,
            body: {
              dataId: String(existingDoc._id),
              indexDataId: existingCustomIndex.dataId
            }
          });
          expect(isApiHttpError(deleteIndexRes.error)).toBe(true);
          expect(deleteIndexRes.error).toMatchObject({ statusCode: 409 });
        }

        const deleteDataRes = await Call(deleteDataHandler, {
          auth: root,
          query: { id: String(existingDoc._id) }
        });
        expect(isApiHttpError(deleteDataRes.error)).toBe(true);
        expect(deleteDataRes.error).toMatchObject({ statusCode: 409 });

        // 入口快速拒绝阶段不应为被拦截的新增/编辑/索引内容消耗 Embedding 推理
        expect(mockGetVectors).not.toHaveBeenCalledWith(
          expect.objectContaining({
            inputs: expect.arrayContaining([
              expect.objectContaining({
                input: expect.stringMatching(/Should also be rejected|Blocked/)
              })
            ])
          })
        );

        // 绕过 API 入口直调服务层事务（模拟入口预检与 sync 启动之间的 TOCTOU 竞态）：事务内 lockForChunkWrite 同样返回 409
        const embModel = getModelTestDefaults().embedding;
        expect(embModel).toBeDefined();
        if (!embModel) {
          throw new Error('Expected test default embedding model');
        }
        const serviceDataItem: DatasetDataItemType = {
          id: String(existingDoc._id),
          teamId: String(root.teamId),
          datasetId,
          collectionId: syncTarget.collectionId,
          sourceName: 'sync-write-guard.txt',
          isOwner: true,
          q: existingDoc.q,
          a: existingDoc.a,
          chunkIndex: existingDoc.chunkIndex,
          indexes: existingDoc.indexes,
          updateTime: existingDoc.updateTime ?? new Date()
        };
        await expect(
          updateDatasetDataSystemIndexes({
            dataId: String(existingDoc._id),
            q: 'TOCTOU system index edit',
            model: embModel
          })
        ).rejects.toMatchObject({ statusCode: 409 });
        await expect(
          updateDatasetDataByIndexes({
            dataId: String(existingDoc._id),
            q: 'TOCTOU full index edit',
            indexes: [{ type: DatasetDataIndexTypeEnum.custom, text: 'TOCTOU custom' }],
            model: embModel
          })
        ).rejects.toMatchObject({ statusCode: 409 });
        await expect(
          createDatasetDataIndex({
            data: serviceDataItem,
            type: DatasetDataIndexTypeEnum.custom,
            text: 'TOCTOU create custom index',
            model: embModel
          })
        ).rejects.toMatchObject({ statusCode: 409 });
        if (existingCustomIndex) {
          await expect(
            updateDatasetDataIndex({
              data: serviceDataItem,
              indexDataId: existingCustomIndex.dataId,
              type: DatasetDataIndexTypeEnum.custom,
              text: 'TOCTOU update custom index',
              model: embModel
            })
          ).rejects.toMatchObject({ statusCode: 409 });
          await expect(
            deleteDatasetDataIndex({
              data: serviceDataItem,
              indexDataId: existingCustomIndex.dataId
            })
          ).rejects.toMatchObject({ statusCode: 409 });
        }
        await expect(deleteDatasetData(serviceDataItem)).rejects.toMatchObject({
          statusCode: 409
        });

        await expect(
          assertDatasetCollectionWritableDuringSync({
            teamId: String(root.teamId),
            datasetId,
            collectionId: syncTarget.collectionId
          })
        ).rejects.toMatchObject({ statusCode: 409 });
      };

      // 排队期（clearBeforePromote=true，尚无 parseRunId）：全部写/编辑/删除/索引入口返回 409
      await assertAllChunkWritesBlockedWith409(seedIndexedDataId);
      expect(await countDatasetDataDocs({ collectionId: syncTarget.collectionId })).toBe(2);

      // 3) Worker 容量校验失败进入 parse.status='error'（仍保留 clearBeforePromote）：写入口仍返回 409，重试后完成替换
      const limitFailSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockRejectedValue(TeamErrEnum.datasetSizeNotEnough);
      const worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: syncTarget.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );
        await assertAllChunkWritesBlockedWith409(seedIndexedDataId);

        // 恢复额度并重试：正常完成暂存 -> 清旧 -> 转正 -> 索引，随后自动解锁写入
        limitFailSpy.mockRestore();
        await retryDocumentTrainingWork({
          scope: {
            teamId: String(root.teamId),
            datasetId,
            collectionId: syncTarget.collectionId
          },
          taskId: syncTarget.collectionId
        });
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: syncTarget.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training).toBeUndefined();
          },
          { timeout: 20_000 }
        );
      } finally {
        limitFailSpy.mockRestore();
        await worker.close();
      }
      const afterRetryDocs = await findDatasetDataDocs({ collectionId: syncTarget.collectionId });
      expect(afterRetryDocs).toHaveLength(1);
      expect(afterRetryDocs[0].q).toContain('Sync target V2 replacement body');

      // 4) 再次同步挂起后主动取消：立刻解锁 pushData 与 insertData，且不丢失原有分块
      const v2Col = await colRepo.findById({
        id: syncTarget.collectionId,
        teamId: String(root.teamId)
      });
      expect(
        await syncCollection(
          { ...v2Col!, dataset: DatasetSchema.parse(dataset) },
          {
            prefetchedSource: { rawText: 'Sync target V3 to be cancelled', title: 'sync-window-v3' }
          }
        )
      ).toBe(DatasetCollectionSyncResultEnum.success);
      await assertAllChunkWritesBlockedWith409();

      const cancelParse = await Call(deleteTrainingDataHandler, {
        auth: root,
        body: { collectionId: syncTarget.collectionId, dataId: syncTarget.collectionId }
      });
      expect(cancelParse.code).toBe(200);

      const pushAfterCancel = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: syncTarget.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Unlocked append after sync cancel' }]
        }
      });
      expect(pushAfterCancel.code).toBe(200);
      const insertAfterCancel = await Call(insertDataHandler, {
        auth: root,
        body: {
          collectionId: syncTarget.collectionId,
          q: 'Unlocked direct insert after sync cancel'
        }
      });
      expect(insertAfterCancel.code).toBe(200);
      const insertedAfterCancelId = insertAfterCancel.data.dataIds[0] as string;
      const editAfterCancel = await Call(updateDataHandler, {
        auth: root,
        body: {
          dataId: insertedAfterCancelId,
          q: 'Unlocked edit after sync cancel'
        }
      });
      expect(editAfterCancel.code).toBe(200);
      const addIndexAfterCancel = await Call(indexCreateHandler, {
        auth: root,
        body: {
          dataId: insertedAfterCancelId,
          type: DatasetDataIndexTypeEnum.custom,
          text: 'Unlocked custom index after sync cancel'
        }
      });
      expect(addIndexAfterCancel.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId: syncTarget.collectionId })).toBe(3);
    } finally {
      await redis.close();
    }
  }, 45_000);

  it('preserves existing website page chunks when async quota fails and recovers both updated and failed-new pages on subsequent re-crawl without re-fetching', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText');

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      // 初始站点已有 1 页（1 条旧分块），后续爬取变更成需要 ~17 条分块的新正文；同时新发现 1 页新 URL
      const v1Body = 'Existing website page V1 single chunk';
      const v2Body = Array.from(
        { length: 17 },
        (_, i) => `Website updated section ${i}: ${'long paragraph content '.repeat(30)}`
      ).join('\n\n');

      const existingPage = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: v1Body,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'Website Page 1 V1',
          rawLink: 'https://crawl.example.com/page-1',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkSize: 512
        }
      });
      expect(await countDatasetDataDocs({ collectionId: existingPage.collectionId })).toBe(1);

      // 模拟额度允许 +1（放行 asyncStaging 1 条入口预检），但拒绝 >= 4 条（Worker 预估 ~12 条必然失败）
      mockGetVectorCount.mockResolvedValue(1);
      let quotaCap = 4;
      const limitSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockImplementation(async ({ insertLen = 0 }) => {
          if (insertLen >= quotaCap) {
            return Promise.reject(TeamErrEnum.datasetSizeNotEnough);
          }
          return { totalPoints: 1000, usedPoints: 0 };
        });

      const worker = await initDatasetTrainingWorker();
      try {
        // 第 1 轮爬取：已有 URL 复用原地 syncCollection(prefetchedSource)，新 URL 走 asyncStaging（不提前写 hashRawText）
        const existingDoc = await colRepo.findById({
          id: existingPage.collectionId,
          teamId: String(root.teamId)
        });
        expect(
          await syncCollection(
            { ...existingDoc!, dataset: DatasetSchema.parse(dataset) },
            { prefetchedSource: { rawText: v2Body, title: 'Website Page 1 V2' } }
          )
        ).toBe(DatasetCollectionSyncResultEnum.success);

        const newPage = await createCollectionAndInsertData({
          dataset: DatasetSchema.parse(dataset),
          rawText: v2Body,
          asyncStaging: true,
          createCollectionParams: {
            datasetId,
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            type: DatasetCollectionTypeEnum.link,
            name: 'Website New Page',
            rawLink: 'https://crawl.example.com/page-new',
            trainingType: DatasetCollectionDataProcessModeEnum.chunk,
            chunkSize: 512
          }
        });

        // Worker 均命中容量超限进入 parse error：旧页 1 条分块与旧 hashRawText 完好保留，新页 hashRawText 保持 undefined
        await vi.waitFor(
          async () => {
            const p1 = await colRepo.findById({
              id: existingPage.collectionId,
              teamId: String(root.teamId)
            });
            const p2 = await colRepo.findById({
              id: newPage.collectionId,
              teamId: String(root.teamId)
            });
            expect(p1?.training?.parse?.status).toBe('error');
            expect(p2?.training?.parse?.status).toBe('error');
          },
          { timeout: 20_000 }
        );

        const p1AfterFail = await colRepo.findById({
          id: existingPage.collectionId,
          teamId: String(root.teamId)
        });
        const p2AfterFail = await colRepo.findById({
          id: newPage.collectionId,
          teamId: String(root.teamId)
        });
        expect(p1AfterFail?.hashRawText).toBe(hashStr(v1Body));
        expect(await countDatasetDataDocs({ collectionId: existingPage.collectionId })).toBe(1);
        expect(p2AfterFail?.hashRawText).toBeUndefined();
        expect(await countDatasetDataDocs({ collectionId: newPage.collectionId })).toBe(0);

        // 扩容后第 2 轮爬取相同正文：两页的 hashRawText 均与 v2Body 不一致，再次原地同步均成功恢复且无重复集合
        quotaCap = 1000;
        expect(
          await syncCollection(
            { ...p1AfterFail!, dataset: DatasetSchema.parse(dataset) },
            { prefetchedSource: { rawText: v2Body, title: 'Website Page 1 V2' } }
          )
        ).toBe(DatasetCollectionSyncResultEnum.success);
        expect(
          await syncCollection(
            { ...p2AfterFail!, dataset: DatasetSchema.parse(dataset) },
            { prefetchedSource: { rawText: v2Body, title: 'Website New Page' } }
          )
        ).toBe(DatasetCollectionSyncResultEnum.success);

        await vi.waitFor(
          async () => {
            const p1 = await colRepo.findById({
              id: existingPage.collectionId,
              teamId: String(root.teamId)
            });
            const p2 = await colRepo.findById({
              id: newPage.collectionId,
              teamId: String(root.teamId)
            });
            expect(p1?.training?.parse).toBeUndefined();
            expect(p2?.training?.parse).toBeUndefined();
          },
          { timeout: 25_000 }
        );

        const p1Recovered = await colRepo.findById({
          id: existingPage.collectionId,
          teamId: String(root.teamId)
        });
        const p2Recovered = await colRepo.findById({
          id: newPage.collectionId,
          teamId: String(root.teamId)
        });
        expect(p1Recovered?.hashRawText).toBe(hashStr(v2Body));
        expect(p1Recovered?.name).toBe('Website Page 1 V2');
        expect(
          await countDatasetDataDocs({ collectionId: existingPage.collectionId })
        ).toBeGreaterThan(5);
        expect(p2Recovered?.hashRawText).toBe(hashStr(v2Body));
        expect(await countDatasetDataDocs({ collectionId: newPage.collectionId })).toBeGreaterThan(
          5
        );
        expect(readSpy).not.toHaveBeenCalled();
        const allCols = await colRepo.listByDataset({
          teamId: String(root.teamId),
          datasetId
        });
        expect(allCols).toHaveLength(2);
      } finally {
        mockGetVectorCount.mockResolvedValue(50);
        limitSpy.mockRestore();
        await worker.close();
      }
    } finally {
      await redis.close();
    }
  }, 45_000);

  it('preserves manual pushData across duplicate initial crawls and safely cancels uncommitted A->B->A reverts (queued & failed) while preserving 409 on committed parseRunId', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      // 1) 首次抓取新页入队（hashRawText 为 undefined）-> 手工 pushData 成功（1 条）-> 再次抓取相同 URL 与正文
      //    不得挂上 clearBeforePromote，Worker 完成后应保留网页分块 + 手工追加行（零丢块）
      const pageBody = Array.from(
        { length: 12 },
        (_, i) => `Initial crawl paragraph ${i}: ${'detailed content segment '.repeat(35)}`
      ).join('\n\n');
      const freshPage = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: pageBody,
        asyncStaging: true,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'Fresh Crawl Page',
          rawLink: 'https://revert.example.com/fresh',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkSize: 512
        }
      });
      const pushOnFresh = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: freshPage.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Manual row appended before first crawl completes' }]
        }
      });
      expect(pushOnFresh.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId: freshPage.collectionId })).toBe(1);

      const freshBeforeRecrawl = await colRepo.findById({
        id: freshPage.collectionId,
        teamId: String(root.teamId)
      });
      const firstTempKey = freshBeforeRecrawl!.training!.parse!.rawTextS3Key!;
      const scheduleDelSpy = vi.spyOn(s3Utils, 'scheduleS3Deletion');
      expect(
        await syncCollection(
          { ...freshBeforeRecrawl!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: pageBody, title: 'Fresh Crawl Page' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.success);

      const freshAfterRecrawl = await colRepo.findById({
        id: freshPage.collectionId,
        teamId: String(root.teamId)
      });
      expect(freshAfterRecrawl?.training?.parse?.clearBeforePromote).toBeUndefined();
      expect(scheduleDelSpy).toHaveBeenCalledWith(
        expect.objectContaining({ bucketName: 'private', key: firstTempKey, delayMs: 0 })
      );

      // 1b) 首次导入一旦已被 Worker 领取（存在 training.runId 且未提交）：周期同步不得抢断执行权或重传原文，按 sameRaw 处理（仅改名）
      const activeInitialRunId = 'claimed-initial-parse-run';
      expect(
        await colRepo.claimTrainingRun({
          collectionId: freshPage.collectionId,
          runId: activeInitialRunId
        })
      ).toBeTruthy();
      const claimedFresh = await colRepo.findById({
        id: freshPage.collectionId,
        teamId: String(root.teamId)
      });
      const keyBeforeClaimedSync = claimedFresh!.training!.parse!.rawTextS3Key!;
      scheduleDelSpy.mockClear();
      expect(
        await syncCollection(
          { ...claimedFresh!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: pageBody, title: 'Fresh Crawl Page' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.sameRaw);
      const afterClaimedSync = await colRepo.findById({
        id: freshPage.collectionId,
        teamId: String(root.teamId)
      });
      expect(afterClaimedSync?.training?.runId).toBe(activeInitialRunId);
      expect(afterClaimedSync?.training?.parse?.rawTextS3Key).toBe(keyBeforeClaimedSync);
      expect(scheduleDelSpy).not.toHaveBeenCalled();
      // 释放种子 runId，交由下方真实 Worker 正常领取完成首次落地
      await connectionMongo.connection.db
        ?.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(freshPage.collectionId) },
          { $unset: { 'training.runId': '' } }
        );

      let worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: freshPage.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training?.parse).toBeUndefined();
          },
          { timeout: 20_000 }
        );
      } finally {
        await worker.close();
      }
      const freshLandedDocs = await findDatasetDataDocs({ collectionId: freshPage.collectionId });
      expect(freshLandedDocs.length).toBeGreaterThan(2);
      expect(
        freshLandedDocs.some((d) =>
          d.q.includes('Manual row appended before first crawl completes')
        )
      ).toBe(true);

      // 2) A -> B (排队中未提交) -> A：撤销未提交的 B 替换任务并回收 keyB，解锁写入，启动 Worker 后不发布 B 且保留 A + 手工行
      const bodyA = 'Landed content A';
      const bodyB = 'Transient content B that reverts before worker runs';
      const colA = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: bodyA,
        createCollectionParams: {
          datasetId,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          type: DatasetCollectionTypeEnum.link,
          name: 'Revert Page',
          rawLink: 'https://revert.example.com/aba',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk
        }
      });
      const pushManualA = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: colA.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Manual row kept across A->B->A' }]
        }
      });
      expect(pushManualA.code).toBe(200);
      expect(await countDatasetDataDocs({ collectionId: colA.collectionId })).toBe(2);

      const snapshotA = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      expect(
        await syncCollection(
          { ...snapshotA!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyB, title: 'Revert Page B' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.success);
      const snapshotBQueued = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      const keyBQueued = snapshotBQueued!.training!.parse!.rawTextS3Key!;
      expect(snapshotBQueued?.training?.parse?.clearBeforePromote).toBe(true);

      scheduleDelSpy.mockClear();
      expect(
        await syncCollection(
          { ...snapshotBQueued!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyA, title: 'Revert Page' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.sameRaw);
      expect(scheduleDelSpy).toHaveBeenCalledWith(
        expect.objectContaining({ bucketName: 'private', key: keyBQueued, delayMs: 0 })
      );
      const afterQueuedRevert = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      expect(afterQueuedRevert?.training?.parse).toBeUndefined();

      // 启动 Worker 后确认 B 不会被发布，且原有 A + 手工行 100% 完好，同时可继续正常写入
      worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: colA.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training).toBeUndefined();
          },
          { timeout: 15_000 }
        );
      } finally {
        await worker.close();
      }
      const docsAfterQueuedRevert = await findDatasetDataDocs({ collectionId: colA.collectionId });
      expect(docsAfterQueuedRevert).toHaveLength(2);
      expect(docsAfterQueuedRevert.some((d) => d.q.includes('Landed content A'))).toBe(true);
      expect(
        docsAfterQueuedRevert.some((d) => d.q.includes('Manual row kept across A->B->A'))
      ).toBe(true);

      // 3) A -> B (容量失败进入 parse error) -> A：同样安全撤销失败任务不触发清旧，保留 A + 手工行并解锁写入
      const snapshotBeforeFailedB = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      expect(
        await syncCollection(
          { ...snapshotBeforeFailedB!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyB, title: 'Revert Page B Failed' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.success);
      const snapshotBForFail = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      const keyBFailed = snapshotBForFail!.training!.parse!.rawTextS3Key!;

      const limitFailSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockRejectedValue(TeamErrEnum.datasetSizeNotEnough);
      worker = await initDatasetTrainingWorker();
      try {
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({
              id: colA.collectionId,
              teamId: String(root.teamId)
            });
            expect(col?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );
      } finally {
        limitFailSpy.mockRestore();
        await worker.close();
      }

      const snapshotBError = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      scheduleDelSpy.mockClear();
      expect(
        await syncCollection(
          { ...snapshotBError!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyA, title: 'Revert Page' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.sameRaw);
      expect(scheduleDelSpy).toHaveBeenCalledWith(
        expect.objectContaining({ bucketName: 'private', key: keyBFailed, delayMs: 0 })
      );
      const afterFailedRevert = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      expect(afterFailedRevert?.training?.parse).toBeUndefined();
      const docsAfterFailedRevert = await findDatasetDataDocs({ collectionId: colA.collectionId });
      expect(docsAfterFailedRevert).toHaveLength(2);
      expect(docsAfterFailedRevert.some((d) => d.q.includes('Landed content A'))).toBe(true);
      expect(
        docsAfterFailedRevert.some((d) => d.q.includes('Manual row kept across A->B->A'))
      ).toBe(true);
      const pushUnlockedAfterRevert = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId: colA.collectionId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          data: [{ q: 'Unlocked append after A->B(error)->A' }]
        }
      });
      expect(pushUnlockedAfterRevert.code).toBe(200);

      // 4) 已提交 parseRunId 的替换批次（同时写入新 hashRawText）：
      //    - 相同正文 B 再次同步：正在转正的就是这份正文，返回 sameRaw（不误伤 Pro 整站过期清理）；
      //    - 不同正文 A 再次同步：仍受 409 互斥保护，不得打断 B 的清旧/转正。
      await colRepo.bumpOrInitializeTraining({
        teamId: String(root.teamId),
        datasetId,
        collectionId: colA.collectionId,
        mode: {
          kind: 'bump',
          resume: true,
          activateParse: true,
          parsePayload: { clearBeforePromote: true }
        }
      });
      await colRepo.claimTrainingRun({ collectionId: colA.collectionId, runId: 'committed-b-run' });
      expect(
        await colRepo.commitTrainingParseStaging({
          collectionId: colA.collectionId,
          runId: 'committed-b-run',
          parseRunId: 'committed-b-parse-run',
          stagedCount: 1,
          update: { hashRawText: hashStr(bodyB) }
        })
      ).toBe(true);
      const committedCol = await colRepo.findById({
        id: colA.collectionId,
        teamId: String(root.teamId)
      });
      expect(
        await syncCollection(
          { ...committedCol!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyB, title: 'Revert Page' } }
        )
      ).toBe(DatasetCollectionSyncResultEnum.sameRaw);
      await expect(
        syncCollection(
          { ...committedCol!, dataset: DatasetSchema.parse(dataset) },
          { prefetchedSource: { rawText: bodyA, title: 'Revert Page' } }
        )
      ).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await redis.close();
    }
  }, 45_000);

  it('rolls back formal inserts and staging deletes when advanceTrainingParsePromotion or completeTrainingParse returns false', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    // 转正完成后立即在索引阶段暂停，避免 501 条逐条跑向量写入拖慢 redis.close()
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();

      // Case A: 501 条分块首页 advanceTrainingParsePromotion 返回 false -> 整页事务必须回滚（正式 0、暂存 501、进度 0）
      // Case B: 5 条分块末页 completeTrainingParse 返回 false -> 整页事务必须回滚（正式 0、暂存 5、parse 仍 active）
      // 先全部种好暂存与提交指针，再启动 Worker，杜绝并发抢跑
      const { collectionId: colA } = await createCollection('rollback-advance.csv');
      const runA = 'rollback-advance-run';
      const chunksA = buildStructuredChunks(501);
      for (let offset = 0; offset < chunksA.length; offset += 500) {
        await stagingRepo.createMany({
          items: chunksA.slice(offset, offset + 500).map((chunk, i) => ({
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId,
            collectionId: colA,
            parseRunId: runA,
            seq: offset + i,
            q: chunk.q,
            a: chunk.a,
            chunkIndex: offset + i,
            indexStatus: DatasetDataIndexStageEnum.index,
            createdAt: new Date()
          }))
        });
      }
      await colRepo.claimTrainingRun({ collectionId: colA, runId: 'seed-advance' });
      await colRepo.commitTrainingParseStaging({
        collectionId: colA,
        runId: 'seed-advance',
        parseRunId: runA,
        stagedCount: 501
      });

      const { collectionId: colB } = await createCollection('rollback-complete.csv');
      const runB = 'rollback-complete-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(5).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: colB,
          parseRunId: runB,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId: colB, runId: 'seed-complete' });
      await colRepo.commitTrainingParseStaging({
        collectionId: colB,
        runId: 'seed-complete',
        parseRunId: runB,
        stagedCount: 5
      });

      let advanceAttempt = 0;
      const allowRetryA = Promise.withResolvers<void>();
      repoHooks.onAdvanceTrainingParsePromotion = async (orig, params) => {
        if (params.collectionId === colA) {
          advanceAttempt += 1;
          if (advanceAttempt === 1) {
            return false;
          }
          await allowRetryA.promise;
        }
        return orig(params);
      };
      repoHooks.onCompleteTrainingParse = async (orig, params) => {
        if (params.collectionId === colB) {
          return false;
        }
        return orig(params);
      };

      const failedA = Promise.withResolvers<Error>();
      const failedB = Promise.withResolvers<Error>();
      const worker = await initDatasetTrainingWorker();
      worker.on('failed', (job, err) => {
        if (job?.data?.collectionId === colA && err) failedA.resolve(err);
        if (job?.data?.collectionId === colB && err) failedB.resolve(err);
      });

      const [errA, errB] = await Promise.race([
        Promise.all([failedA.promise, failedB.promise]),
        new Promise<[Error, Error]>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for rollback failures')), 20_000)
        )
      ]);
      expect(errA.message).toMatch(/Failed to advance staged parse promotion progress/);
      expect(errB.message).toMatch(/Failed to complete staged parse promotion/);

      // 首页推进被拒时必须彻底回滚：无条件断言正式 0、暂存 501、nextPromoteSeq=0
      const colStateA = await colRepo.findById({ id: colA, teamId: String(root.teamId) });
      expect(colStateA?.training?.parse?.nextPromoteSeq).toBe(0);
      expect(await countDatasetDataDocs({ collectionId: colA })).toBe(0);
      expect(
        await countStagedChunksForRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId: colA,
          parseRunId: runA
        })
      ).toBe(501);

      // 末页完成被拒时必须彻底回滚：正式 0、暂存仍保留全部 5 条、parse 保持 active
      expect(await countDatasetDataDocs({ collectionId: colB })).toBe(0);
      expect(
        await countStagedChunksForRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId: colB,
          parseRunId: runB
        })
      ).toBe(5);
      const colStateB = await colRepo.findById({ id: colB, teamId: String(root.teamId) });
      expect(colStateB?.training?.parse).toMatchObject({ status: 'active', parseRunId: runB });

      // 放行 Case A 重试后，全部 501 条无损转正
      allowRetryA.resolve();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: colA, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 25_000 }
      );
      expect(await countDatasetDataDocs({ collectionId: colA })).toBe(501);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
    }
  }, 45_000);

  it('fileId + backup Worker rejects malformed CSV with unclosed quotes via failTrainingParse with zero formal rows', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'malformed-backup.csv',
      rawText: 'q,a\n"unclosed,answer1\nrow2,answer2'
    });

    try {
      const { root, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.backup
      });
      const { collectionId } = await createCollection('malformed-backup.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse?.status).toBe('error');
        },
        { timeout: 15_000 }
      );

      const failedCol = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      expect(failedCol?.training?.parse?.errorMsg).toContain('Invalid dataset import content');
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

  it.each([
    DatasetCollectionDataProcessModeEnum.backup,
    DatasetCollectionDataProcessModeEnum.template
  ])(
    'fileId + %s Worker rejects duplicate/invalid CSV headers via failTrainingParse with zero formal rows',
    async (trainingType) => {
      const redis = await openTrainingQueue(redisUrl);
      const colRepo = injectRepo(DatasetCollectionRepoToken);

      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: `invalid-header-${trainingType}.csv`,
        rawText: 'q,q,a\nfirst,second,answer'
      });

      try {
        const { root, createCollection } = await createStagingTestContext({ trainingType });
        const { collectionId } = await createCollection(`invalid-header-${trainingType}.csv`);

        await initDatasetTrainingWorker();
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
            expect(col?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );

        const failedCol = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
        expect(failedCol?.training?.parse?.errorMsg).toContain('Invalid dataset import headers');
        expect(await countDatasetDataDocs({ collectionId })).toBe(0);
      } finally {
        await redis.close();
      }
    },
    25_000
  );

  it.each([
    DatasetCollectionDataProcessModeEnum.backup,
    DatasetCollectionDataProcessModeEnum.template
  ])(
    'fileId + %s preserves legacy custom metadata columns on initial parse and reTrainingCollection',
    async (trainingType) => {
      const redis = await openTrainingQueue(redisUrl);
      const colRepo = injectRepo(DatasetCollectionRepoToken);

      vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: `legacy-meta-${trainingType}.csv`,
        rawText: 'q,a,category,SourceURL\nLegacy Q,Legacy A,docs,https://example.com'
      });

      try {
        const { root, createCollection } = await createStagingTestContext({ trainingType });
        const { collectionId } = await createCollection(`legacy-meta-${trainingType}.csv`);

        await initDatasetTrainingWorker();
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
            expect(col?.training?.parse).toBeUndefined();
          },
          { timeout: 15_000 }
        );

        const initialDocs = await findDatasetDataDocs({ collectionId });
        expect(initialDocs).toHaveLength(1);
        expect(initialDocs[0]).toMatchObject({
          q: 'Legacy Q',
          a: 'Legacy A',
          metadata: { category: 'docs', SourceURL: 'https://example.com' }
        });

        // 存量带自定义元数据列的集合触发重训：在原集合中替换分块，保留自定义元数据
        mockGetVectorCount.mockResolvedValueOnce(1);
        const capacity = vi.spyOn(teamLimit, 'checkDatasetIndexLimit');
        const retrainRes = await Call(reTrainingHandler, {
          auth: root,
          body: {
            collectionId,
            trainingType
          }
        });
        expect(retrainRes.code).toBe(200);
        expect(retrainRes.data.collectionId).toBe(collectionId);

        await vi.waitFor(
          async () => {
            const newCol = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(newCol?.training?.parse).toBeUndefined();
          },
          { timeout: 15_000 }
        );

        // 流式 CSV 只替换一条旧索引，净增为零。
        expect(capacity).toHaveBeenCalledWith({ teamId: String(root.teamId), insertLen: 0 });
        const retrainedDocs = await findDatasetDataDocs({ collectionId });
        expect(retrainedDocs).toHaveLength(1);
        expect(String(retrainedDocs[0]._id)).not.toBe(String(initialDocs[0]._id));
        expect(retrainedDocs[0]).toMatchObject({
          q: 'Legacy Q',
          a: 'Legacy A',
          metadata: { category: 'docs', SourceURL: 'https://example.com' }
        });
      } finally {
        await redis.close();
      }
    },
    35_000
  );

  it('aborts clearing before deleting any old formal chunks, transitions to error state, and recovers cleanly on subsequent syncCollection', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    try {
      const { root, dataset, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      const scenarios: Array<{
        name: string;
        stagedSeqs: number[];
        expectedError: RegExp;
      }> = [
        {
          name: 'missing-all-staged-rows',
          stagedSeqs: [],
          expectedError: /missing or incomplete before clearing/i
        },
        {
          name: 'partial-count-mismatch',
          stagedSeqs: [0, 1],
          expectedError: /missing or incomplete before clearing/i
        },
        {
          name: 'head-seq-gap',
          stagedSeqs: [1, 2, 3],
          expectedError: /sequence gap before clearing/i
        }
      ];

      for (const scenario of scenarios) {
        const { collectionId } = await createCollection(`${scenario.name}.txt`);
        await insertDatasetDataDocs([
          {
            teamId: root.teamId,
            tmbId: root.tmbId,
            datasetId,
            collectionId,
            q: `Original formal chunk A (${scenario.name})`,
            chunkIndex: 0
          },
          {
            teamId: root.teamId,
            tmbId: root.tmbId,
            datasetId,
            collectionId,
            q: `Original formal chunk B (${scenario.name})`,
            chunkIndex: 1
          }
        ]);

        const parseRunId = `corrupt-run-${scenario.name}`;
        if (scenario.stagedSeqs.length > 0) {
          await stagingRepo.createMany({
            items: scenario.stagedSeqs.map((seq) => ({
              teamId: String(root.teamId),
              tmbId: String(root.tmbId),
              datasetId,
              collectionId,
              parseRunId,
              seq,
              q: `Staged chunk ${seq}`,
              chunkIndex: seq,
              indexStatus: DatasetDataIndexStageEnum.index as const,
              createdAt: new Date()
            }))
          });
        }

        const recoveryBody = `Recovered V2 body for ${scenario.name}`;
        // 复用 createCollection 已建立的真实 training.usageId，仅切为 clearBeforePromote=true 并提交损坏的暂存批次（同时写入新 hashRawText）
        await colRepo.bumpOrInitializeTraining({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          mode: {
            kind: 'bump',
            resume: true,
            activateParse: true,
            parsePayload: { clearBeforePromote: true }
          }
        });
        const seedRunId = `seed-corrupt-${scenario.name}`;
        await colRepo.claimTrainingRun({ collectionId, runId: seedRunId });
        expect(
          await colRepo.commitTrainingParseStaging({
            collectionId,
            runId: seedRunId,
            parseRunId,
            stagedCount: 3,
            update: { hashRawText: hashStr(recoveryBody) }
          })
        ).toBe(true);
        // 释放种子 runId，交由真实 Worker 领取并触发清旧前置校验
        await connectionMongo.connection.db
          ?.collection('dataset_collections')
          .updateOne(
            { _id: new Types.ObjectId(collectionId) },
            { $unset: { 'training.runId': '' } }
          );

        let worker = await initDatasetTrainingWorker();
        try {
          await enqueueDatasetTrainingBatch({
            teamId: String(root.teamId),
            collectionIds: [collectionId]
          });
          await vi.waitFor(
            async () => {
              const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
              expect(col?.training?.parse?.status).toBe('error');
            },
            { timeout: 15_000 }
          );
          // 先等待首轮 Worker 彻底退出当前 Job，再验证后续取消/排队与恢复，避免旧 Job 尚在收尾期与 BullMQ 去重竞态
          await worker.close();

          const failedCol = await colRepo.findById({
            id: collectionId,
            teamId: String(root.teamId)
          });
          expect(failedCol?.training?.parse).toMatchObject({
            status: 'error',
            parseRunId
          });
          expect(failedCol?.training?.parse?.errorMsg).toMatch(scenario.expectedError);

          // 核心不变量 1：清旧前置校验拦截后，原有 2 条正式分块必须 100% 完好无损
          const remainingDocs = await findDatasetDataDocs({ collectionId });
          expect(remainingDocs).toHaveLength(2);
          expect(remainingDocs.map((d) => d.q).sort()).toEqual([
            `Original formal chunk A (${scenario.name})`,
            `Original formal chunk B (${scenario.name})`
          ]);

          // 核心不变量 2：提交暂存不提前覆写顶层 hashRawText；无论取消后再同步 B，还是恢复排队中重复同步 B，都不会误判 sameRaw
          if (scenario.name === 'missing-all-staged-rows') {
            const originalBody = `Original formal body (${scenario.name})`;
            await connectionMongo.connection.db?.collection('dataset_collections').updateOne(
              { _id: new Types.ObjectId(collectionId) },
              {
                $set: {
                  type: DatasetCollectionTypeEnum.link,
                  rawLink: 'https://recover.example.com/doc',
                  hashRawText: hashStr(originalBody)
                }
              }
            );

            // 路径 A：先取消失败批次，再同步 B（绝不能误判 sameRaw）
            expect(
              await cancelDocumentTrainingTask({
                scope: { teamId: String(root.teamId), datasetId, collectionId },
                taskId: collectionId
              })
            ).toBe(true);
            const afterCancelCol = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(afterCancelCol?.hashRawText).toBe(hashStr(originalBody));
            expect(afterCancelCol?.training?.parse).toBeUndefined();

            // Worker 离线期间（模拟排队积压）连续两次同步 B（绝不能误判 sameRaw 撤销刚排队的任务）
            expect(
              await syncCollection(
                { ...afterCancelCol!, dataset: DatasetSchema.parse(dataset) },
                { prefetchedSource: { rawText: recoveryBody, title: 'Recovered Link Doc' } }
              )
            ).toBe(DatasetCollectionSyncResultEnum.success);

            const queuedRecoveryCol = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(queuedRecoveryCol?.training?.parse).toMatchObject({
              status: 'active',
              clearBeforePromote: true
            });
            expect(queuedRecoveryCol?.hashRawText).toBe(hashStr(originalBody));

            // 排队中再次同步 B：继续保持排队重建，而不是误判 sameRaw 撤销任务
            expect(
              await syncCollection(
                { ...queuedRecoveryCol!, dataset: DatasetSchema.parse(dataset) },
                { prefetchedSource: { rawText: recoveryBody, title: 'Recovered Link Doc' } }
              )
            ).toBe(DatasetCollectionSyncResultEnum.success);
            const stillQueuedCol = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(stillQueuedCol?.training?.parse).toMatchObject({
              status: 'active',
              clearBeforePromote: true
            });

            worker = await initDatasetTrainingWorker();
            await vi.waitFor(
              async () => {
                const recovered = await colRepo.findById({
                  id: collectionId,
                  teamId: String(root.teamId)
                });
                expect(recovered?.training?.parse).toBeUndefined();
                expect(recovered?.hashRawText).toBe(hashStr(recoveryBody));
                expect(recovered?.parseIncomplete).toBeUndefined();
              },
              { timeout: 15_000 }
            );
            const recoveredDocs = await findDatasetDataDocs({ collectionId });
            expect(recoveredDocs).toHaveLength(1);
            expect(recoveredDocs[0].q).toContain(recoveryBody);
          }

          // 核心不变量 3：部分清旧/转正后即使失败并取消，parseIncomplete 仍阻止误判 sameRaw 并强制下轮同步清旧
          if (scenario.name === 'partial-count-mismatch') {
            const partialBody = `Partial original (${scenario.name})`;
            await connectionMongo.connection.db?.collection('dataset_collections').updateOne(
              { _id: new Types.ObjectId(collectionId) },
              {
                $set: {
                  type: DatasetCollectionTypeEnum.link,
                  rawLink: 'https://partial.example.com/doc',
                  parseIncomplete: true
                },
                $unset: { hashRawText: '' }
              }
            );
            expect(
              await cancelDocumentTrainingTask({
                scope: { teamId: String(root.teamId), datasetId, collectionId },
                taskId: collectionId
              })
            ).toBe(true);
            const cancelledPartialCol = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(cancelledPartialCol?.parseIncomplete).toBe(true);
            expect(cancelledPartialCol?.hashRawText).toBeUndefined();

            worker = await initDatasetTrainingWorker();
            expect(
              await syncCollection(
                { ...cancelledPartialCol!, dataset: DatasetSchema.parse(dataset) },
                { prefetchedSource: { rawText: partialBody, title: 'Rebuilt After Partial' } }
              )
            ).toBe(DatasetCollectionSyncResultEnum.success);

            await vi.waitFor(
              async () => {
                const rebuilt = await colRepo.findById({
                  id: collectionId,
                  teamId: String(root.teamId)
                });
                expect(rebuilt?.training?.parse).toBeUndefined();
                expect(rebuilt?.parseIncomplete).toBeUndefined();
                expect(rebuilt?.hashRawText).toBe(hashStr(partialBody));
              },
              { timeout: 15_000 }
            );
            const rebuiltDocs = await findDatasetDataDocs({ collectionId });
            expect(rebuiltDocs).toHaveLength(1);
            expect(rebuiltDocs[0].q).toContain(partialBody);
          }
        } finally {
          await worker.close();
        }
      }
    } finally {
      await redis.close();
    }
  }, 45_000);

  it('preserves manual pushData rows when direct syncCollection recovers an initial parse that failed before promoting page 1', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    try {
      const { root, dataset, datasetId, createCollection } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });
      const { collectionId } = await createCollection('initial-fail-keep-manual.html');
      const webBody = 'Initial web page body recovered without cancelling';

      await connectionMongo.connection.db?.collection('dataset_collections').updateOne(
        { _id: new Types.ObjectId(collectionId) },
        {
          $set: {
            type: DatasetCollectionTypeEnum.link,
            rawLink: 'https://initial-recover.example.com/page'
          }
        }
      );

      // 首次异步导入期间用户通过 pushData 手工追加 1 条分块
      const pushRes = await Call(pushHandler, {
        auth: root,
        body: {
          collectionId,
          data: [{ q: 'Manual chunk confirmed during initial import', a: 'Manual A' }]
        }
      });
      expect(pushRes.code).toBe(200);
      expect(await findDatasetDataDocs({ collectionId })).toHaveLength(1);

      // 模拟首次导入提交暂存后、尚未转正任何一页（!hashRawText && !parseIncomplete）前因缺行落入 error 终态
      const failedParseRunId = 'initial-missing-staged-run';
      await colRepo.claimTrainingRun({ collectionId, runId: 'run-initial-corrupt' });
      expect(
        await colRepo.commitTrainingParseStaging({
          collectionId,
          runId: 'run-initial-corrupt',
          parseRunId: failedParseRunId,
          stagedCount: 1,
          update: { hashRawText: hashStr(webBody) }
        })
      ).toBe(true);
      await stagingRepo.deleteBatchByParseRun({
        teamId: String(root.teamId),
        datasetId,
        collectionId,
        parseRunId: failedParseRunId,
        limit: 10
      });
      await connectionMongo.connection.db
        ?.collection('dataset_collections')
        .updateOne({ _id: new Types.ObjectId(collectionId) }, { $unset: { 'training.runId': '' } });

      let worker = await initDatasetTrainingWorker();
      try {
        await enqueueDatasetTrainingBatch({
          teamId: String(root.teamId),
          collectionIds: [collectionId]
        });
        await vi.waitFor(
          async () => {
            const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
            expect(col?.training?.parse?.status).toBe('error');
          },
          { timeout: 15_000 }
        );
        await worker.close();

        const failedCol = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
        expect(failedCol?.training?.parse).toMatchObject({
          status: 'error',
          parseRunId: failedParseRunId
        });
        expect(failedCol?.hashRawText).toBeUndefined();
        expect(failedCol?.parseIncomplete).toBeUndefined();

        // 不经取消，直接对同一正文触发 syncCollection（模拟 Pro 重爬直接恢复）：不得置 clearBeforePromote=true
        expect(
          await syncCollection(
            { ...failedCol!, dataset: DatasetSchema.parse(dataset) },
            { prefetchedSource: { rawText: webBody, title: 'Recovered Initial Page' } }
          )
        ).toBe(DatasetCollectionSyncResultEnum.success);

        const queuedCol = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
        expect(queuedCol?.training?.parse?.status).toBe('active');
        expect(queuedCol?.training?.parse?.clearBeforePromote).toBeUndefined();

        worker = await initDatasetTrainingWorker();
        await vi.waitFor(
          async () => {
            const recovered = await colRepo.findById({
              id: collectionId,
              teamId: String(root.teamId)
            });
            expect(recovered?.training?.parse).toBeUndefined();
            expect(recovered?.hashRawText).toBe(hashStr(webBody));
            expect(recovered?.parseIncomplete).toBeUndefined();
          },
          { timeout: 15_000 }
        );

        // 网页正文与手工追加分块均完整保留（共 2 行）
        const finalDocs = await findDatasetDataDocs({ collectionId });
        expect(finalDocs).toHaveLength(2);
        expect(finalDocs.map((d) => d.q).sort()).toEqual([
          webBody,
          'Manual chunk confirmed during initial import'
        ]);
      } finally {
        await worker.close();
      }
    } finally {
      await redis.close();
    }
  }, 30_000);
});

describe('Plan A staged chunk deletion & orphan cleanup (Mongo-only)', () => {
  it('cleans up staged chunks in batches during cleanupDeletedCollections after marked deletion', async () => {
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();
    const { collectionId } = await createCollection('to-mark-delete.csv');
    const { collectionId: siblingCollectionId } = await createCollection('sibling-keep.csv');
    const createdAt = new Date();

    await stagingRepo.createMany({
      items: [
        ...Array.from({ length: 501 }, (_, idx) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId: 'marked-delete-run',
          seq: idx,
          target: 'data' as const,
          q: `marked-del-${idx}`,
          a: '',
          chunkIndex: idx,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt
        })),
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: siblingCollectionId,
          parseRunId: 'sibling-keep-run',
          seq: 0,
          target: 'data' as const,
          q: 'sibling-keep-0',
          a: '',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt
        }
      ]
    });

    const collection = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
    expect(collection).not.toBeNull();

    await runInTransaction(
      (tx) =>
        delCollection({
          collections: [collection!],
          tx
        }),
      { dialect: 'mongo' }
    );

    expect(await colRepo.listDeletingIds({ teamId: String(root.teamId), datasetId })).toContain(
      collectionId
    );

    await cleanupDeletedCollections({ teamId: String(root.teamId), datasetId });

    expect(await colRepo.listDeletingIds({ teamId: String(root.teamId), datasetId })).not.toContain(
      collectionId
    );
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId: 'marked-delete-run',
          limit: 10
        })
      ).items
    ).toHaveLength(0);
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: siblingCollectionId,
          parseRunId: 'sibling-keep-run',
          limit: 10
        })
      ).items
    ).toHaveLength(1);
  });

  it('reclaims expired uncommitted orphan staging batches while preserving expired committed batches', async () => {
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();
    const { collectionId: committedColId } = await createCollection('long-downtime-committed.csv');
    const { collectionId: orphanColId } = await createCollection('crashed-uncommitted.csv');

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600_000);
    await stagingRepo.createMany({
      items: [
        ...buildStructuredChunks(3).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: committedColId,
          parseRunId: 'committed-old-run',
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: tenDaysAgo
        })),
        ...buildStructuredChunks(4).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: orphanColId,
          parseRunId: 'uncommitted-old-orphan',
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: tenDaysAgo
        }))
      ]
    });

    await colRepo.claimTrainingRun({ collectionId: committedColId, runId: 'seed-run' });
    await colRepo.commitTrainingParseStaging({
      collectionId: committedColId,
      runId: 'seed-run',
      parseRunId: 'committed-old-run',
      stagedCount: 3
    });

    // 新增：模拟超长在途写入（>24h 且尚未提交 parseRunId，但集合当前仍由该 trainingRunId 活跃持有）
    const { collectionId: activeInFlightColId } = await createCollection('slow-in-flight-25h.csv');
    await colRepo.claimTrainingRun({
      collectionId: activeInFlightColId,
      runId: 'active-slow-run-25h'
    });
    await stagingRepo.createMany({
      items: buildStructuredChunks(5).map((chunk, seq) => ({
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId,
        collectionId: activeInFlightColId,
        parseRunId: 'in-flight-old-run',
        trainingRunId: 'active-slow-run-25h',
        seq,
        q: chunk.q,
        a: chunk.a,
        chunkIndex: seq,
        indexStatus: DatasetDataIndexStageEnum.index as const,
        createdAt: tenDaysAgo
      }))
    });

    const result = await cleanupOrphanDatasetParseChunks({
      before: new Date(Date.now() - 24 * 3600_000)
    });
    expect(result).toEqual({ deletedCount: 4, protectedRuns: 2 });

    // 已提交的 10 天前批次与在途活跃写入的 10 天前批次均完整保留，已失权未提交孤儿全部清除
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: activeInFlightColId,
          parseRunId: 'in-flight-old-run',
          limit: 10
        })
      ).items
    ).toHaveLength(5);

    // 一旦该在途 Worker 失权被新 runId 接管，再巡检即可安全回收其遗留未提交暂存行
    await colRepo.claimTrainingRun({
      collectionId: activeInFlightColId,
      runId: 'new-takeover-run'
    });
    const afterTakeover = await cleanupOrphanDatasetParseChunks({
      before: new Date(Date.now() - 24 * 3600_000)
    });
    expect(afterTakeover.deletedCount).toBe(5);
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: activeInFlightColId,
          parseRunId: 'in-flight-old-run',
          limit: 10
        })
      ).items
    ).toHaveLength(0);

    // 已提交的 10 天前批次必须完整保留，未提交孤儿必须全部清除
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: committedColId,
          parseRunId: 'committed-old-run',
          limit: 10
        })
      ).items
    ).toHaveLength(3);
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: orphanColId,
          parseRunId: 'uncommitted-old-orphan',
          limit: 10
        })
      ).items
    ).toHaveLength(0);
  });

  it('advances orphan scan cursor across ticks past older protected committed batches without stalling', async () => {
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();

    const baseTime = Date.now() - 10 * 24 * 3600_000;
    const protectedRuns: Array<{ collectionId: string; parseRunId: string }> = [];
    for (let i = 0; i < 4; i += 1) {
      const { collectionId } = await createCollection(`protected-${i}.csv`);
      const parseRunId = `cursor-protected-${i}`;
      protectedRuns.push({ collectionId, parseRunId });
      await stagingRepo.createMany({
        items: buildStructuredChunks(2).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date(baseTime + i * 1_000)
        }))
      });
      await colRepo.claimTrainingRun({ collectionId, runId: `seed-run-${i}` });
      await colRepo.commitTrainingParseStaging({
        collectionId,
        runId: `seed-run-${i}`,
        parseRunId,
        stagedCount: 2
      });
    }

    const { collectionId: orphanColId } = await createCollection('later-orphan.csv');
    await stagingRepo.createMany({
      items: buildStructuredChunks(3).map((chunk, seq) => ({
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId,
        collectionId: orphanColId,
        parseRunId: 'cursor-later-orphan',
        seq,
        q: chunk.q,
        a: chunk.a,
        chunkIndex: seq,
        indexStatus: DatasetDataIndexStageEnum.index as const,
        createdAt: new Date(baseTime + 10_000)
      }))
    });

    const cutoff = new Date(Date.now() - 24 * 3600_000);
    // 第 1 轮受 maxInspectedRuns=2 截断，仅检查最老 2 个受保护批次并记住游标
    const tick1 = await cleanupOrphanDatasetParseChunks({ before: cutoff, maxInspectedRuns: 2 });
    expect(tick1).toEqual({ deletedCount: 0, protectedRuns: 2 });

    // 第 2/3 轮沿游标继续推进，不会从头重扫被前序受保护批次卡死，最终清除排在后面的孤儿批次并归零游标
    let totalDeleted = tick1.deletedCount;
    for (let tick = 0; tick < 4; tick += 1) {
      const res = await cleanupOrphanDatasetParseChunks({ before: cutoff, maxInspectedRuns: 2 });
      totalDeleted += res.deletedCount;
    }
    expect(totalDeleted).toBe(3);

    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId: orphanColId,
          parseRunId: 'cursor-later-orphan',
          limit: 10
        })
      ).items
    ).toHaveLength(0);
    for (const run of protectedRuns) {
      expect(
        (
          await stagingRepo.listBatchForPromotion({
            teamId: String(root.teamId),
            datasetId,
            collectionId: run.collectionId,
            parseRunId: run.parseRunId,
            limit: 10
          })
        ).items
      ).toHaveLength(2);
    }
  });

  it('cleans up only the cancelled parseRunId without deleting a newer batch written to the same collection', async () => {
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();
    const { collectionId } = await createCollection('cancel-scope-isolation.txt');

    const cancelledRunId = 'cancelled-failed-run';
    const newerRunId = 'newer-concurrent-run';

    await stagingRepo.createMany({
      items: [
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId: cancelledRunId,
          seq: 0,
          q: 'Old failed batch chunk',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        },
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId,
          parseRunId: newerRunId,
          seq: 0,
          q: 'Newer active batch chunk',
          chunkIndex: 0,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }
      ]
    });

    await colRepo.claimTrainingRun({ collectionId, runId: 'run-cancel-old' });
    expect(
      await colRepo.commitTrainingParseStaging({
        collectionId,
        runId: 'run-cancel-old',
        parseRunId: cancelledRunId,
        stagedCount: 1
      })
    ).toBe(true);
    expect(
      await colRepo.failTrainingParse({
        collectionId,
        runId: 'run-cancel-old',
        expectedParseRunId: cancelledRunId,
        errorMsg: 'Simulated integrity failure'
      })
    ).toBe(true);

    expect(
      await cancelDocumentTrainingTask({
        scope: { teamId: String(root.teamId), datasetId, collectionId },
        taskId: collectionId
      })
    ).toBe(true);

    await vi.waitFor(
      async () => {
        const oldRemaining = await stagingRepo.countByParseRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId: cancelledRunId
        });
        expect(oldRemaining).toBe(0);
      },
      { timeout: 10_000 }
    );

    // 新批次必须完好保留，绝不被旧取消回调误删
    const newerRemaining = await stagingRepo.countByParseRun({
      teamId: String(root.teamId),
      datasetId,
      collectionId,
      parseRunId: newerRunId
    });
    expect(newerRemaining).toBe(1);
  });

  it('blocks anomaly-list chunk editing with 409 during clearBeforePromote sync window while allowing non-edit parse retry', async () => {
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();
    const { collectionId } = await createCollection('anomaly-edit-lock.txt');

    // 插入一条历史训练失败分块
    await insertDatasetDataDocs([
      {
        teamId: root.teamId,
        tmbId: root.tmbId,
        datasetId,
        collectionId,
        q: 'Original failed chunk',
        chunkIndex: 0,
        indexStatus: DatasetDataIndexStageEnum.index
      }
    ]);
    const [failedDoc] = await findDatasetDataDocs({ collectionId });
    expect(failedDoc).toBeDefined();
    await connectionMongo.connection.db
      ?.collection('dataset_datas')
      .updateOne({ _id: failedDoc._id }, { $set: { errorMsg: 'Previous index error' } });

    // 将集合切入同步待清空窗口（clearBeforePromote=true）
    await colRepo.bumpOrInitializeTraining({
      teamId: String(root.teamId),
      datasetId,
      collectionId,
      mode: {
        kind: 'bump',
        resume: true,
        activateParse: true,
        parsePayload: { clearBeforePromote: true }
      }
    });

    // 1) API 入口编辑异常分块返回 409
    const apiRes = await Call(updateTrainingDataHandler, {
      auth: root,
      body: {
        dataId: String(failedDoc._id),
        q: 'Edited during sync clearing window'
      }
    });
    expect(isApiHttpError(apiRes.error)).toBe(true);
    expect(apiRes.error).toMatchObject({ statusCode: 409 });

    // 2) 绕过 API 入口直调服务层编辑（防 TOCTOU）：事务内 lockTrainingForRetry 同样抛 409
    await expect(
      retryDocumentTrainingWork({
        scope: { teamId: String(root.teamId), datasetId, collectionId },
        taskId: String(failedDoc._id),
        edit: { q: 'TOCTOU anomaly edit' }
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    const unchangedDocs = await findDatasetDataDocs({ collectionId });
    expect(unchangedDocs[0].q).toBe('Original failed chunk');

    // 3) 同步解析本身失败后，无编辑的 parse 重试仍必须放行解锁
    await colRepo.claimTrainingRun({ collectionId, runId: 'run-sync-fail' });
    expect(
      await colRepo.failTrainingParse({
        collectionId,
        runId: 'run-sync-fail',
        errorMsg: 'Temporary upstream fetch error'
      })
    ).toBe(true);

    // 失败态同步窗口仍拦截异常分块编辑
    await expect(
      retryDocumentTrainingWork({
        scope: { teamId: String(root.teamId), datasetId, collectionId },
        taskId: String(failedDoc._id),
        edit: { q: 'Blocked while sync failed' }
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // 但无 edit 的 parse 重试正常放行并将 parse 恢复为 active
    await retryDocumentTrainingWork({
      scope: { teamId: String(root.teamId), datasetId, collectionId },
      taskId: collectionId
    });
    const retriedCol = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
    expect(retriedCol?.training?.parse).toMatchObject({
      status: 'active',
      clearBeforePromote: true
    });
  });
});
