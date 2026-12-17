import fileHandler from '@/pages/api/core/dataset/collection/create/fileId';
import reTrainingHandler from '@/pages/api/core/dataset/collection/create/reTrainingCollection';
import detailHandler from '@/pages/api/core/dataset/collection/detail';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import { cancelDocumentTrainingTask } from '@/service/core/dataset/training/documentActions';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import type { DatasetParseChunkRepository } from '@fastgpt/dal/db/repos/datasetParseChunk/repo.type';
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
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { DatasetSchema } from '@fastgpt/global/core/dataset/type';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import * as systemConstants from '@fastgpt/service/common/system/constants';
import {
  createCollectionAndInsertData,
  delCollection
} from '@fastgpt/service/core/dataset/collection/controller';
import { getOrCreateChunkImagePrefixId } from '@fastgpt/service/core/dataset/collection/entity';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createChunkImageKey } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { cleanupOrphanDatasetParseChunks } from '@fastgpt/service/core/dataset/training/mongo/progress';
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
import { getModelTestDefaults } from '@test/modelCache';
import { countDatasetDataDocs, findDatasetDataDocs } from '@test/utils/datasetDataFixture';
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
  onUsageTaskRegister?: (
    orig: UsageTaskRepository['register'],
    ...args: Parameters<UsageTaskRepository['register']>
  ) => ReturnType<UsageTaskRepository['register']>;
  onAfterRunInTransactionCommit?: () => void;
};

const { mockCountPromptTokens, repoHooks } = vi.hoisted(() => ({
  mockCountPromptTokens: vi.fn(),
  repoHooks: {} as RepoHooks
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
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: async () => ({ filename: 'large-import.csv' })
  })
}));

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
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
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
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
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

  it('promotes pre-staged asyncStaging collections (websiteProcessor path) without re-fetching URL while preserving hashRawText', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText');
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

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

      expect(created.results.insertLen).toBeGreaterThan(0);
      // 建集合瞬间尚未写入正式表，已原子绑定 hashRawText 与已提交 parseRunId
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBe(0);
      const initialCol = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      expect(initialCol?.hashRawText).toBeTruthy();
      expect(initialCol?.training?.parse).toMatchObject({
        status: 'active',
        parseRunId: expect.any(String),
        stagedCount: created.results.insertLen,
        nextPromoteSeq: 0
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

      // 全程不重新抓取远端 URL，全部分块转正至正式表且暂存清空
      expect(readSpy).not.toHaveBeenCalled();
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBe(
        created.results.insertLen
      );
      expect(
        await stagingRepo.deleteBatchByScope({
          scope: { teamId: String(root.teamId), datasetId, collectionId: created.collectionId }
        })
      ).toBe(0);
    } finally {
      await redis.close();
      limitSpy.mockRestore();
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

      const gapFailed = Promise.withResolvers<Error>();
      const tailFailed = Promise.withResolvers<Error>();
      const worker = await initDatasetTrainingWorker();
      worker.on('failed', (job, err) => {
        if (job?.data.collectionId === gapColId) gapFailed.resolve(err);
        if (job?.data.collectionId === shortTailColId) tailFailed.resolve(err);
      });

      const [gapErr, tailErr] = await Promise.race([
        Promise.all([gapFailed.promise, tailFailed.promise]),
        new Promise<[Error, Error]>((_, reject) =>
          setTimeout(
            () => reject(new Error('Timed out waiting for sequence-gap/count-mismatch failure')),
            15_000
          )
        )
      ]);
      expect(gapErr.message).toMatch(/sequence gap/);
      expect(await countDatasetDataDocs({ collectionId: gapColId })).toBe(0);
      expect(
        (await colRepo.findById({ id: gapColId, teamId: String(root.teamId) }))?.training?.parse
      ).toMatchObject({ status: 'active', parseRunId: gapRunId, stagedCount: 1200 });
      expect(tailErr.message).toMatch(/count mismatch/);
      expect(await countDatasetDataDocs({ collectionId: shortTailColId })).toBe(0);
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

      const failedPromise = Promise.withResolvers<Error>();
      const worker = await initDatasetTrainingWorker();
      worker.on('failed', (_job, err) => failedPromise.resolve(err));

      await enqueueDatasetTrainingBatch({
        teamId: String(root.teamId),
        collectionIds: [collectionId]
      });

      const err = await Promise.race([
        failedPromise.promise,
        new Promise<Error>((_, reject) =>
          setTimeout(
            () => reject(new Error('Timed out waiting for missing-staging failure')),
            15_000
          )
        )
      ]);
      expect(err.message).toMatch(/Committed staged parse chunks missing/);

      const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
      expect(col?.training?.parse).toMatchObject({
        status: 'active',
        parseRunId
      });
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

  it('syncCollection preserves old data on pre-staging failure and promotes updated content even if remote source goes down', async () => {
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

      // 1) 预暂存阶段容量校验失败：旧集合与正式分块必须完整保留，且无残留暂存行
      const v2Text = 'Updated link body version 2';
      const readSpy = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
        title: 'sync-doc-v2',
        rawText: v2Text
      });
      const limitFailSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockRejectedValueOnce(TeamErrEnum.datasetSizeNotEnough);

      await expect(
        syncCollection({ ...oldCollection!, dataset: DatasetSchema.parse(dataset) })
      ).rejects.toBe(TeamErrEnum.datasetSizeNotEnough);
      expect(await colRepo.findById({ id: initial.collectionId })).not.toBeNull();
      expect(await countDatasetDataDocs({ collectionId: initial.collectionId })).toBe(1);
      limitFailSpy.mockRestore();

      // 2) 同步成功后远端源站立即宕机：Worker 直接搬运预暂存批次，绝不二次抓取源站
      const syncResult = await syncCollection({
        ...oldCollection!,
        dataset: DatasetSchema.parse(dataset)
      });
      expect(syncResult).toBe(DatasetCollectionSyncResultEnum.success);
      const readCountAfterSync = readSpy.mock.calls.length;

      readSpy.mockRejectedValue(new Error('Remote source unavailable during worker promotion'));

      const collectionsAfterSync = await colRepo.listByDataset({
        teamId: String(root.teamId),
        datasetId
      });
      expect(collectionsAfterSync).toHaveLength(1);
      const syncedCollectionId = String(collectionsAfterSync[0]._id);
      expect(syncedCollectionId).not.toBe(initial.collectionId);

      const prePromoted = await colRepo.findById({
        id: syncedCollectionId,
        teamId: String(root.teamId)
      });
      expect(prePromoted?.hashRawText).toBe(hashStr(v2Text));
      expect(prePromoted?.training?.parse).toMatchObject({
        status: 'active',
        parseRunId: expect.any(String),
        stagedCount: 1,
        nextPromoteSeq: 0
      });

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({
            id: syncedCollectionId,
            teamId: String(root.teamId)
          });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      // Worker 转正期间零次额外回源抓取
      expect(readSpy).toHaveBeenCalledTimes(readCountAfterSync);
      const promotedDocs = await findDatasetDataDocs({ collectionId: syncedCollectionId });
      expect(promotedDocs).toHaveLength(1);
      expect(promotedDocs[0].q).toContain('Updated link body version 2');
      expect(
        (
          await stagingRepo.listBatchForPromotion({
            teamId: String(root.teamId),
            datasetId,
            collectionId: syncedCollectionId,
            parseRunId: prePromoted!.training!.parse!.parseRunId!,
            limit: 10
          })
        ).items
      ).toHaveLength(0);

      // 3) 源站恢复后同源再次同步必须返回 sameRaw，不重复重建
      readSpy.mockResolvedValue({ title: 'sync-doc-v2', rawText: v2Text });
      const latestCol = await colRepo.findById({
        id: syncedCollectionId,
        teamId: String(root.teamId)
      });
      expect(await syncCollection({ ...latestCol!, dataset: DatasetSchema.parse(dataset) })).toBe(
        DatasetCollectionSyncResultEnum.sameRaw
      );
    } finally {
      await redis.close();
    }
  }, 30_000);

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

  it('verifies legacy v4.18.3 claim filter matches pre-committed staging before drain and matches zero after cutover drain', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);

    try {
      const { root, dataset, datasetId } = await createStagingTestContext({
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      });

      const created = await createCollectionAndInsertData({
        dataset: DatasetSchema.parse(dataset),
        rawText: 'Pre-staged crawler page body for cutover drain verification.',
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
      // 排空前：v4.18.3 旧版领取条件会命中该预暂存集合，印证必须按「先停旧消费端再起新生产端」与「回滚先排空」顺序切换
      expect(await rawCollections.countDocuments(legacyClaimFilter)).toBe(1);
      const beforeDrain = await colRepo.findById({
        id: created.collectionId,
        teamId: String(root.teamId)
      });
      const parseRunId = beforeDrain!.training!.parse!.parseRunId!;
      expect(parseRunId).toBeTruthy();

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

      // 新版 Worker 排空后：旧版领取条件、parseRunId 残留与暂存表均归零，可安全切换回旧版镜像
      expect(await rawCollections.countDocuments(legacyClaimFilter)).toBe(0);
      expect(
        await rawCollections.countDocuments({
          _id: new Types.ObjectId(created.collectionId),
          'training.parse.parseRunId': { $exists: true }
        })
      ).toBe(0);
      expect(
        (
          await stagingRepo.listBatchForPromotion({
            teamId: String(root.teamId),
            datasetId,
            collectionId: created.collectionId,
            parseRunId,
            limit: 10
          })
        ).items
      ).toHaveLength(0);
      expect(await countDatasetDataDocs({ collectionId: created.collectionId })).toBe(1);
    } finally {
      await redis.close();
    }
  }, 30_000);

  it('syncCollection aborts replacement and preserves old collection data if pre-staged chunks are removed before commit', async () => {
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, dataset, datasetId } = await createStagingTestContext({
      trainingType: DatasetCollectionDataProcessModeEnum.chunk
    });

    const v1Text = 'Protected v1 body before sync';
    const initial = await createCollectionAndInsertData({
      dataset: DatasetSchema.parse(dataset),
      rawText: v1Text,
      createCollectionParams: {
        datasetId,
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        type: DatasetCollectionTypeEnum.link,
        name: 'sync-orphan-race',
        rawLink: 'https://sync.example.com/orphan-race',
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      }
    });
    const oldCollection = await colRepo.findById({
      id: initial.collectionId,
      teamId: String(root.teamId)
    });
    expect(await countDatasetDataDocs({ collectionId: initial.collectionId })).toBe(1);

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'sync-orphan-race',
      rawText: 'Updated v2 body wiped by orphan cleanup before commit'
    });

    // 模拟预暂存完成后、删旧建新事务提交前触发 >24h 孤儿巡检删空未绑定暂存行
    let wiped = false;
    repoHooks.onStagingCreateMany = async (orig, params) => {
      const inserted = await orig(params);
      if (!wiped) {
        wiped = true;
        const cleanup = await cleanupOrphanDatasetParseChunks({
          before: new Date(Date.now() + 60_000)
        });
        expect(cleanup.deletedCount).toBeGreaterThanOrEqual(1);
      }
      return inserted;
    };

    await expect(
      syncCollection({ ...oldCollection!, dataset: DatasetSchema.parse(dataset) })
    ).rejects.toThrow(/Pre-staged parse/);

    // 事务必须回滚：旧集合与原有正式分块完整保留，且未产生空新集合
    const collections = await colRepo.listByDataset({
      teamId: String(root.teamId),
      datasetId
    });
    expect(collections.map((item) => String(item._id))).toEqual([initial.collectionId]);
    expect(await countDatasetDataDocs({ collectionId: initial.collectionId })).toBe(1);

    // 同步验证：即使暂存行未被删除，一旦预暂存超过 12h 安全窗口（逼近 24h 孤儿巡检阈值），commitInTx 也必须拒绝并保旧数据。
    // 将 stagedAt 设在 13h 之前并在首次暂存写入后立即恢复真实时钟，避免篡改驱动心跳计时器。
    const realNow = Date.now.bind(Date);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow() - 13 * 60 * 60 * 1000);
    repoHooks.onStagingCreateMany = async (orig, params) => {
      const inserted = await orig(params);
      nowSpy.mockRestore();
      return inserted;
    };
    try {
      await expect(
        syncCollection({ ...oldCollection!, dataset: DatasetSchema.parse(dataset) })
      ).rejects.toThrow(/exceeded safe commit window/);
      expect(await countDatasetDataDocs({ collectionId: initial.collectionId })).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  }, 20_000);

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
        await stagingRepo.countByParseRun({
          teamId: String(root.teamId),
          datasetId,
          collectionId: colA,
          parseRunId: runA
        })
      ).toBe(501);

      // 末页完成被拒时必须彻底回滚：正式 0、暂存仍保留全部 5 条、parse 保持 active
      expect(await countDatasetDataDocs({ collectionId: colB })).toBe(0);
      expect(
        await stagingRepo.countByParseRun({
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

        // 存量带自定义元数据列的集合触发重训：旧集合被替换后，新集合仍完整解析并保留全部元数据，不发生 1→0 丢失
        const retrainRes = await Call(reTrainingHandler, {
          auth: root,
          body: {
            collectionId,
            trainingType
          }
        });
        expect(retrainRes.code).toBe(200);
        const newCollectionId = retrainRes.data.collectionId as string;
        expect(newCollectionId).not.toBe(collectionId);

        await vi.waitFor(
          async () => {
            const newCol = await colRepo.findById({
              id: newCollectionId,
              teamId: String(root.teamId)
            });
            expect(newCol?.training?.parse).toBeUndefined();
          },
          { timeout: 15_000 }
        );

        expect(await countDatasetDataDocs({ collectionId })).toBe(0);
        const retrainedDocs = await findDatasetDataDocs({ collectionId: newCollectionId });
        expect(retrainedDocs).toHaveLength(1);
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
});

describe('Plan A staged chunk deletion & orphan cleanup (Mongo-only)', () => {
  it('cleans up staged chunks via afterCommit when deleting a collection', async () => {
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    const { root, datasetId, createCollection } = await createStagingTestContext();
    const { collectionId } = await createCollection('to-delete.csv');

    await stagingRepo.createMany({
      items: buildStructuredChunks(12).map((chunk, seq) => ({
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId,
        collectionId,
        parseRunId: 'delete-run',
        seq,
        q: chunk.q,
        a: chunk.a,
        chunkIndex: seq,
        indexStatus: DatasetDataIndexStageEnum.index as const,
        createdAt: new Date()
      }))
    });
    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId: 'delete-run',
          limit: 50
        })
      ).items
    ).toHaveLength(12);

    const collection = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
    expect(collection).not.toBeNull();

    await runInTransaction(
      (tx) =>
        delCollection({
          collections: [collection!],
          delImg: false,
          delFile: false,
          tx
        }),
      { dialect: 'mongo' }
    );

    expect(
      (
        await stagingRepo.listBatchForPromotion({
          teamId: String(root.teamId),
          datasetId,
          collectionId,
          parseRunId: 'delete-run',
          limit: 10
        })
      ).items
    ).toHaveLength(0);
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
});
