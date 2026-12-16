import fileHandler from '@/pages/api/core/dataset/collection/create/fileId';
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
import {
  ChunkSettingModeEnum,
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum,
  ParagraphChunkAIModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import * as systemConstants from '@fastgpt/service/common/system/constants';
import { delCollection } from '@fastgpt/service/core/dataset/collection/controller';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { cleanupOrphanDatasetParseChunks } from '@fastgpt/service/core/dataset/training/mongo/progress';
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
  const originalStagingFlag = serviceEnv.DATASET_CHUNK_STAGING_ENABLED;
  const originalSynonymFlag = serviceEnv.DATASET_SYNONYM_ENABLED;

  beforeEach(() => {
    repoHooks.onStagingCreateMany = undefined;
    repoHooks.onStagingDeleteByIds = undefined;
    repoHooks.onCommitTrainingParseStaging = undefined;
    repoHooks.onFindActiveTrainingParseState = undefined;
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
    Object.assign(serviceEnv, {
      DATASET_CHUNK_STAGING_ENABLED: true,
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
    repoHooks.onUsageTaskRegister = undefined;
    repoHooks.onAfterRunInTransactionCommit = undefined;
    Object.assign(serviceEnv, {
      DATASET_CHUNK_STAGING_ENABLED: originalStagingFlag,
      DATASET_SYNONYM_ENABLED: originalSynonymFlag
    });
    vi.restoreAllMocks();
  });

  it('defaults DATASET_CHUNK_STAGING_ENABLED to false so rolling upgrades with v4.18.3 workers never see half-promoted batches', async () => {
    expect(originalStagingFlag).toBe(false);

    const redis = await openTrainingQueue(redisUrl);
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    Object.assign(serviceEnv, { DATASET_CHUNK_STAGING_ENABLED: originalStagingFlag });

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'rolling-upgrade-safe.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(501), rawTextLength: 10_020 }
    });
    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamAIPoints')
      .mockRejectedValue(TeamErrEnum.aiPointsNotEnough);

    let stagingWrites = 0;
    let commitStagingCalls = 0;
    repoHooks.onStagingCreateMany = async (orig, params) => {
      stagingWrites += 1;
      return orig(params);
    };
    repoHooks.onCommitTrainingParseStaging = async (orig, params) => {
      commitStagingCalls += 1;
      return orig(params);
    };

    try {
      const { root, createCollection } = await createStagingTestContext();
      const { collectionId } = await createCollection('rolling-upgrade-safe.csv');

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const col = await colRepo.findById({ id: collectionId, teamId: String(root.teamId) });
          expect(col?.training?.parse).toBeUndefined();
        },
        { timeout: 20_000 }
      );

      // 默认关闭暂存期间绝不写 dataset_parse_chunks 或 parseRunId；单事务整体落库并清掉 parse，旧节点按 active 条件接管不会重复写入
      expect(stagingWrites).toBe(0);
      expect(commitStagingCalls).toBe(0);
      expect(await countDatasetDataDocs({ collectionId })).toBe(501);
      expect(
        await colRepo.completeTrainingParse({
          collectionId,
          runId: 'legacy-v4-18-3-run'
        })
      ).toBe(false);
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
        parseRunId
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

  it('drains an already-committed parseRunId even when DATASET_CHUNK_STAGING_ENABLED is flipped to false and bypasses staging for new parses', async () => {
    const redis = await openTrainingQueue(redisUrl);
    const stagingRepo = injectRepo(DatasetParseChunkRepoToken);
    const colRepo = injectRepo(DatasetCollectionRepoToken);

    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'rollback-toggle.csv',
      rawText: '',
      importedTable: { chunks: buildStructuredChunks(15), rawTextLength: 300 }
    });

    try {
      const { root, datasetId, createCollection } = await createStagingTestContext();
      const { collectionId: preCommittedColId } = await createCollection('pre-committed.csv');

      // 预先写入一个已提交暂存批次（模拟升级回滚前处于搬运中的文档）
      const parseRunId = 'pre-rollback-run';
      await stagingRepo.createMany({
        items: buildStructuredChunks(3).map((chunk, seq) => ({
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId,
          collectionId: preCommittedColId,
          parseRunId,
          seq,
          q: chunk.q,
          a: chunk.a,
          chunkIndex: seq,
          indexStatus: DatasetDataIndexStageEnum.index as const,
          createdAt: new Date()
        }))
      });
      await colRepo.claimTrainingRun({ collectionId: preCommittedColId, runId: 'seed-run' });
      await colRepo.commitTrainingParseStaging({
        collectionId: preCommittedColId,
        runId: 'seed-run',
        parseRunId
      });

      // 关闭开关后创建新文档，同时重新投递已有暂存文档
      Object.assign(serviceEnv, { DATASET_CHUNK_STAGING_ENABLED: false });
      let newStagingWrites = 0;
      repoHooks.onStagingCreateMany = async (orig, params) => {
        newStagingWrites += 1;
        return orig(params);
      };
      const { collectionId: directColId } = await createCollection('direct-single-tx.csv');
      await enqueueDatasetTrainingBatch({
        teamId: String(root.teamId),
        collectionIds: [preCommittedColId]
      });

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          const [col1, col2] = await Promise.all([
            colRepo.findById({ id: preCommittedColId, teamId: String(root.teamId) }),
            colRepo.findById({ id: directColId, teamId: String(root.teamId) })
          ]);
          expect(col1?.training?.parse).toBeUndefined();
          expect(col2?.training?.parse).toBeUndefined();
        },
        { timeout: 15_000 }
      );

      expect(newStagingWrites).toBe(0);
      expect(await countDatasetDataDocs({ collectionId: preCommittedColId })).toBe(3);
      expect(await countDatasetDataDocs({ collectionId: directColId })).toBe(15);
      expect(
        (
          await stagingRepo.listBatchForPromotion({
            teamId: String(root.teamId),
            datasetId,
            collectionId: preCommittedColId,
            parseRunId,
            limit: 10
          })
        ).items
      ).toHaveLength(0);
    } finally {
      await redis.close();
    }
  }, 25_000);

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
        parseRunId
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
      parseRunId: 'committed-old-run'
    });

    const result = await cleanupOrphanDatasetParseChunks({
      before: new Date(Date.now() - 24 * 3600_000)
    });
    expect(result).toEqual({ deletedCount: 4, protectedRuns: 1 });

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
        parseRunId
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
