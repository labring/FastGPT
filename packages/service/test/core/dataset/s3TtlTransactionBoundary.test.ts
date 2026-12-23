import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { closeDbRuntime, getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import { createOceanBaseTestHarness, type OceanBaseTestHarness } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as s3Utils from '@fastgpt/service/common/s3/utils';
import { finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import * as modelCatalogService from '@fastgpt/service/core/ai/model/catalog/service';
import {
  cleanupDeletedCollections,
  createCollectionAndInsertData,
  createCollections,
  markCollectionsForDeletion,
  resolveCreateCollectionAndInsertTxRepos
} from '@fastgpt/service/core/dataset/collection/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';
import * as synonymService from '@fastgpt/service/core/dataset/synonym/service';
import {
  appendDatasetIndexTraining,
  createPendingDatasetData,
  resolveAppendDatasetIndexTrainingTxRepos
} from '@fastgpt/service/core/dataset/training/orchestration';
import { serviceEnv } from '@fastgpt/service/env';
import * as walletSubUtils from '@fastgpt/service/support/wallet/sub/utils';
import { getFakeUsers } from '@test/datas/users';
import { createDefaultTestModelHandle, getModelTestDefaults } from '@test/modelCache';
import { insertAppDoc } from '@test/utils/appFixture';
import { countChatItemDocs } from '@test/utils/chatItemFixture';
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';
import { countDatasetDataDocs, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const hybridObTables = [
  's3_ttls',
  'app_chat_logs',
  'chats',
  'chatitems',
  'chat_item_responses',
  'chat_checkpoints',
  'chat_subagent_items'
] as const;
const hybridObDdls = hybridObTables.map((table) => {
  const tableHeader = new RegExp(`CREATE TABLE IF NOT EXISTS \`${table}\`\\s*\\(`);
  const matched = coreOceanBaseDdls.find((ddl) => tableHeader.test(ddl));
  if (!matched) {
    throw new Error(`Missing OceanBase DDL for table: ${table}`);
  }
  return matched;
});
let sharedObHarness: OceanBaseTestHarness | undefined;
let sharedObUrl: string | undefined;

const restoreMongoRuntime = async () => {
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
};

const withHybridOceanBaseMongoRuntime = async (fn: () => Promise<void>) => {
  await closeDbRuntime();
  try {
    if (sharedObUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: sharedObUrl,
        requireLegacyMongo: true
      });
    } else {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        requireLegacyMongo: true,
        transactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })
      });
    }
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};

const createTestDataset = async () => {
  const { owner } = await getFakeUsers(1);
  const defaults = getModelTestDefaults();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 's3-ttl-boundary-dataset',
      agentModelId: defaults.llm!.modelId,
      vectorModelId: defaults.embedding!.modelId
    }
  });
  return {
    owner,
    teamId: String(owner.teamId),
    tmbId: String(owner.tmbId),
    datasetId: String(dataset._id),
    dataset
  };
};

describe('PR OB-2 S3-TTL production transaction boundary', () => {
  beforeAll(async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) return;
    sharedObHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...hybridObTables],
      ddls: hybridObDdls
    });
    const row = await sharedObHarness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const parsedUrl = new URL(obUri);
    parsedUrl.pathname = `/${row.db}`;
    sharedObUrl = parsedUrl.toString();
    await restoreMongoRuntime();
  }, 60_000);

  beforeEach(() => {
    // 模型目录与套餐读取均与本文件的 S3-TTL 事务边界无关，固定隔离返回，避免独立 OB 仓储切换后提前打断目标事务断言。
    vi.spyOn(modelCatalogService, 'getTeamModelHandle').mockResolvedValue(
      createDefaultTestModelHandle()
    );
    vi.spyOn(walletSubUtils, 'getTeamPlanStatus').mockResolvedValue({
      totalPoints: null,
      usedPoints: null,
      datasetMaxSize: null
    });
    vi.spyOn(walletSubUtils, 'getTeamStandPlan').mockResolvedValue({
      [SubTypeEnum.standard]: undefined
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (getConfiguredDbRuntime()?.dialect !== 'mongo') {
      await restoreMongoRuntime();
    }
  });

  afterAll(async () => {
    await closeDbRuntime();
    await sharedObHarness?.close();
    sharedObHarness = undefined;
    sharedObUrl = undefined;
    configureDalRuntime({ dialect: 'mongo' });
  }, 60_000);

  it('createCollections omits S3TtlRepoToken for folders and declares it for authorized S3 files', async () => {
    const { teamId, tmbId, datasetId } = await createTestDataset();
    const ownFileKey = `dataset/${datasetId}/owned-source.pdf`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: ownFileKey,
      bucketName: S3Buckets.private,
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(async () => {
      // 1. 纯 Mongo 目录不声明 S3TtlRepoToken，但因声明了 OB-capable ResourcePermissionRepoToken 在混合模式下 fail-closed，零 Mongo 写入。
      await expect(
        createCollections({
          collections: [
            {
              teamId,
              tmbId,
              datasetId,
              name: 'hybrid-folder',
              type: DatasetCollectionTypeEnum.folder
            }
          ]
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls[0]?.callbackRan).toBe(false);
      expect(txCalls[0]?.options).not.toHaveProperty('dialect');
      expect(txCalls[0]?.repos).toEqual(
        expect.arrayContaining([
          DatasetCollectionRepoToken,
          DatasetRepoToken,
          ResourcePermissionRepoToken
        ])
      );
      expect(txCalls[0]?.repos).not.toContain(S3TtlRepoToken);
      expect(
        await connectionMongo.connection.collection('dataset_collections').countDocuments({
          datasetId: new Types.ObjectId(datasetId),
          name: 'hybrid-folder'
        })
      ).toBe(0);

      // 2. 携带自有 S3 文件的集合声明 S3TtlRepoToken，在混合模式下进入回调前即 fail-closed 拒绝，零 Mongo 写入。
      await expect(
        createCollections({
          collections: [
            {
              teamId,
              tmbId,
              datasetId,
              name: 'hybrid-s3-file',
              type: DatasetCollectionTypeEnum.file,
              fileId: ownFileKey
            }
          ]
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls[1]?.callbackRan).toBe(false);
      expect(txCalls[1]?.options).not.toHaveProperty('dialect');
      expect(txCalls[1]?.repos).toContain(S3TtlRepoToken);
      expect(
        await connectionMongo.connection.collection('dataset_collections').countDocuments({
          datasetId: new Types.ObjectId(datasetId),
          name: 'hybrid-s3-file'
        })
      ).toBe(0);
    });

    // 3. 纯 Mongo 模式下目录与 S3 文件集合均创建成功并原子移除 S3 TTL。
    const [folder] = await createCollections({
      collections: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'mongo-folder',
          type: DatasetCollectionTypeEnum.folder
        }
      ]
    });
    expect(folder.name).toBe('mongo-folder');
    const [created] = await createCollections({
      collections: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'mongo-s3-file',
          type: DatasetCollectionTypeEnum.file,
          fileId: ownFileKey
        }
      ]
    });
    expect(created.fileId).toBe(ownFileKey);
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [ownFileKey]
      })
    ).resolves.toEqual([]);
  });

  it('createCollectionAndInsertData separates pure-Mongo link/text branches from S3 file/chunk-image branches', async () => {
    const { teamId, tmbId, datasetId, dataset } = await createTestDataset();
    const ownFileKey = `dataset/${datasetId}/insert-file.pdf`;
    const chunkImagePrefixId = createEntityId();
    const chunkImageKey = `dataset/${datasetId}/chunk-images/${chunkImagePrefixId}/file/${'a'.repeat(32)}.png`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: ownFileKey,
      bucketName: S3Buckets.private,
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    const baseCollectionParams = {
      teamId,
      tmbId,
      datasetId,
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
      chunkTriggerMinSize: 1000,
      chunkSettingMode: ChunkSettingModeEnum.auto,
      chunkSplitMode: DataChunkSplitModeEnum.paragraph,
      chunkSize: 1024,
      indexSize: 512,
      customPdfParse: false
    };

    await withHybridOceanBaseMongoRuntime(async () => {
      // 1. needsParse 的 link 集合无 S3 fileId：不声明 S3TtlRepoToken，但因含 OB-capable ResourcePermissionRepoToken 在混合模式 fail-closed。
      //    事务前模型校验可能触发独立的纯 Mongo 事务，因此按 DatasetCollectionRepoToken 筛选目标建档事务。
      const linkStart = txCalls.length;
      await expect(
        createCollectionAndInsertData({
          dataset,
          createCollectionParams: {
            ...baseCollectionParams,
            type: DatasetCollectionTypeEnum.link,
            name: 'hybrid-link',
            rawLink: 'https://example.com'
          }
        })
      ).rejects.toThrow(DbConfigurationError);
      const linkCreateTxs = txCalls
        .slice(linkStart)
        .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
      expect(linkCreateTxs).toHaveLength(1);
      expect(linkCreateTxs[0]?.callbackRan).toBe(false);
      expect(linkCreateTxs[0]?.repos).toContain(ResourcePermissionRepoToken);
      expect(linkCreateTxs[0]?.repos).not.toContain(S3TtlRepoToken);

      // 2. 纯文本 virtual 集合：不声明 S3TtlRepoToken，但因含 OB-capable ResourcePermissionRepoToken 在混合模式 fail-closed。
      const textStart = txCalls.length;
      await expect(
        createCollectionAndInsertData({
          dataset,
          rawText: 'plain text content without s3 images',
          createCollectionParams: {
            ...baseCollectionParams,
            type: DatasetCollectionTypeEnum.virtual,
            name: 'hybrid-plain-text'
          }
        })
      ).rejects.toThrow(DbConfigurationError);
      const textCreateTxs = txCalls
        .slice(textStart)
        .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
      expect(textCreateTxs).toHaveLength(1);
      expect(textCreateTxs[0]?.callbackRan).toBe(false);
      expect(textCreateTxs[0]?.repos).toContain(ResourcePermissionRepoToken);
      expect(textCreateTxs[0]?.repos).not.toContain(S3TtlRepoToken);

      // 3. 携带 S3 fileId 的集合：声明 S3TtlRepoToken，混合模式进回调前失败，零写入。
      const fileFailStart = txCalls.length;
      await expect(
        createCollectionAndInsertData({
          dataset,
          createCollectionParams: {
            ...baseCollectionParams,
            type: DatasetCollectionTypeEnum.file,
            name: 'hybrid-file-fail',
            fileId: ownFileKey
          }
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(fileFailStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);

      // 4. 携带分块内嵌 S3 图片的集合：声明 S3TtlRepoToken，混合模式进回调前失败，零写入。
      const chunkImgFailStart = txCalls.length;
      await expect(
        createCollectionAndInsertData({
          dataset,
          rawText: `chunk with inline image ![img](${chunkImageKey})`,
          createCollectionParams: {
            ...baseCollectionParams,
            type: DatasetCollectionTypeEnum.virtual,
            name: 'hybrid-chunk-img-fail',
            chunkImagePrefixId
          }
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(chunkImgFailStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect(
        await connectionMongo.connection.collection('dataset_collections').countDocuments({
          datasetId: new Types.ObjectId(datasetId),
          name: { $in: ['hybrid-file-fail', 'hybrid-chunk-img-fail'] }
        })
      ).toBe(0);
    });

    // 5. 纯 Mongo 模式下 link、纯文本、S3 fileId 与分块内嵌图集合均成功落库。
    const linkResult = await createCollectionAndInsertData({
      dataset,
      createCollectionParams: {
        ...baseCollectionParams,
        type: DatasetCollectionTypeEnum.link,
        name: 'mongo-link-ok',
        rawLink: 'https://example.com'
      }
    });
    expect(linkResult.collectionId).toBeTruthy();

    const textResult = await createCollectionAndInsertData({
      dataset,
      rawText: 'plain text content without s3 images',
      createCollectionParams: {
        ...baseCollectionParams,
        type: DatasetCollectionTypeEnum.virtual,
        name: 'mongo-plain-text-ok'
      }
    });
    expect(textResult.results.insertLen).toBe(1);

    const fileOk = await createCollectionAndInsertData({
      dataset,
      createCollectionParams: {
        ...baseCollectionParams,
        type: DatasetCollectionTypeEnum.file,
        name: 'mongo-file-ok',
        fileId: ownFileKey
      }
    });
    expect(fileOk.collectionId).toBeTruthy();
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [ownFileKey]
      })
    ).resolves.toEqual([]);

    const chunkImgOk = await createCollectionAndInsertData({
      dataset,
      rawText: `chunk with inline image ![img](${chunkImageKey})`,
      createCollectionParams: {
        ...baseCollectionParams,
        type: DatasetCollectionTypeEnum.virtual,
        name: 'mongo-chunk-img-ok',
        chunkImagePrefixId
      }
    });
    expect(chunkImgOk.results.insertLen).toBe(1);
  });

  it('createPendingDatasetData declares S3TtlRepoToken only when dataset S3 imageId is present', async () => {
    const { teamId, tmbId, datasetId } = await createTestDataset();
    const [collection] = await createCollections({
      collections: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'pending-target',
          type: DatasetCollectionTypeEnum.virtual
        }
      ]
    });
    const collectionId = String(collection._id);
    const scope = { teamId, tmbId, datasetId, collectionId };
    const imageKey = `dataset/${datasetId}/pending-img.png`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: imageKey,
      bucketName: S3Buckets.private,
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(async () => {
      const textIds = await createPendingDatasetData({
        scope,
        data: [{ q: 'text-only chunk' }],
        indexStatus: DatasetDataIndexStageEnum.index
      });
      expect(textIds).toHaveLength(1);
      expect(txCalls[0]?.repos).toEqual([DatasetDataRepoToken]);

      await expect(
        createPendingDatasetData({
          scope,
          data: [{ q: '', imageId: imageKey }],
          indexStatus: DatasetDataIndexStageEnum.imageParse
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls[1]?.callbackRan).toBe(false);
      expect(txCalls[1]?.repos).toEqual([DatasetDataRepoToken, S3TtlRepoToken]);
      expect(await countDatasetDataDocs({ collectionId })).toBe(1);
    });

    const imageIds = await createPendingDatasetData({
      scope,
      data: [{ q: '', imageId: imageKey }],
      indexStatus: DatasetDataIndexStageEnum.imageParse
    });
    expect(imageIds).toHaveLength(1);
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [imageKey]
      })
    ).resolves.toEqual([]);
  });

  it('markCollectionsForDeletion and cleanupDeletedCollections fail closed in hybrid mode and clean up in pure Mongo mode', async () => {
    const { teamId, tmbId, datasetId } = await createTestDataset();
    const ownFileKey = `dataset/${datasetId}/cleanup-file.pdf`;
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'cleanup-target',
          nameSortKey: buildDatasetCollectionNameSortKey('cleanup-target'),
          type: DatasetCollectionTypeEnum.file,
          fileId: ownFileKey
        }
      ]
    });
    const collectionId = String(collection._id);
    await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'chunk before cleanup',
        chunkIndex: 0,
        indexes: []
      }
    ]);

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(async () => {
      const markStart = txCalls.length;
      await expect(
        markCollectionsForDeletion({ teamId, datasetId, collectionIds: [collectionId] })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(markStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })
      ).not.toBeNull();
    });

    await markCollectionsForDeletion({ teamId, datasetId, collectionIds: [collectionId] });
    expect(await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })).toBeNull();

    await withHybridOceanBaseMongoRuntime(async () => {
      const cleanupStart = txCalls.length;
      await expect(cleanupDeletedCollections({ teamId, datasetId })).rejects.toThrow(
        DbConfigurationError
      );
      expect(txCalls.slice(cleanupStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect(await countDatasetDataDocs({ collectionId })).toBe(1);
    });

    const scheduleDeletionSpy = vi.spyOn(s3Utils, 'scheduleS3Deletion');
    await cleanupDeletedCollections({ teamId, datasetId });
    expect(await countDatasetDataDocs({ collectionId })).toBe(0);
    expect(scheduleDeletionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: 'private',
        keys: [ownFileKey],
        delayMs: 0
      })
    );
  });

  it('preChatRound and finalizeChatRound omit S3TtlRepoToken for text chats and declare it for file chats', async () => {
    const { teamId, tmbId } = await createTestDataset();
    const app = await insertAppDoc({
      teamId,
      tmbId,
      name: 'Chat Boundary App',
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);
    const chatFileKey = `chat/${appId}/attachment.txt`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: chatFileKey,
      bucketName: S3Buckets.private,
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    const baseChatArgs = {
      teamId,
      tmbId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      source: ChatSourceEnum.online,
      nodes: [
        {
          nodeId: 'start',
          name: 'start',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          inputs: [],
          outputs: []
        }
      ],
      aiContent: {
        obj: ChatRoleEnum.AI as const,
        value: [{ text: { content: 'ok' } }]
      },
      durationSeconds: 1
    };

    const runChatRound = async ({
      chatId,
      dataId,
      value
    }: {
      chatId: string;
      dataId: string;
      value: Parameters<typeof preChatRound>[0]['userContent']['value'];
    }) => {
      const start = txCalls.length;
      const userContent = {
        dataId,
        obj: ChatRoleEnum.Human as const,
        value
      };
      const prepared = await preChatRound({
        ...baseChatArgs,
        chatId,
        responseChatItemId: dataId,
        userContent
      });
      try {
        await finalizeChatRound({
          ...baseChatArgs,
          chatId: prepared.chatId,
          userContent,
          aiContent: {
            ...baseChatArgs.aiContent,
            dataId
          }
        });
        await prepared.titleGeneration;
      } finally {
        await prepared.releaseGenerationLease?.();
      }
      return txCalls.slice(start);
    };

    const assertChatRoundTxCalls = (
      calls: typeof txCalls,
      { expectS3Ttl, expectHybridOb }: { expectS3Ttl: boolean; expectHybridOb: boolean }
    ) => {
      // PR OB-7（#9137）已将 AppChatLog 接入 OceanBase：混合模式下 finalizeChatRound 末尾的
      // pushAppChatLogRound 会以显式 `{ dialect: 'oceanbase' }` 自开隐式事务写 app_chat_logs；
      // 此处仍校验 preChatRound / finalizeChatRound 主事务（无显式 dialect）的 S3Ttl 仓储声明。
      const roundCalls = calls.filter((call) => call.options.dialect === undefined);
      expect(roundCalls).toHaveLength(2);
      roundCalls.forEach((call) => {
        expect(call.callbackRan).toBe(true);
        if (expectS3Ttl) {
          expect(call.repos).toContain(S3TtlRepoToken);
        } else {
          expect(call.repos).not.toContain(S3TtlRepoToken);
        }
      });

      if (expectHybridOb) {
        const appChatLogCalls = calls.filter((call) => call.options.dialect === 'oceanbase');
        expect(appChatLogCalls).toHaveLength(1);
        expect(appChatLogCalls[0]?.options).toMatchObject({
          dialect: 'oceanbase',
          datasource: 'log'
        });
        expect(appChatLogCalls[0]?.callbackRan).toBe(true);
        expect(appChatLogCalls[0]?.error).toBeUndefined();
        expect(appChatLogCalls[0]?.repos).toEqual([]);
      } else {
        expect(calls).toHaveLength(2);
      }
    };

    // 真实 SeekDB 混合模式下：PR OB-16 已将 chat 域 5 表全部接入 OceanBase，
    // preChatRound/finalizeChatRound 声明的全部仓储（含可选 S3TtlRepoToken）均属纯 OceanBase 事务，
    // 文本与附件轮次均直接路由 OceanBase 原子提交且 Mongo 零写入。
    // 默认 CI 无 SeekDB 时不进入占位 127.0.0.1:2881 连接，改由下方纯 Mongo 分支校验事务声明与 TTL 清除。
    if (sharedObUrl) {
      const obChatFileKey = `chat/${appId}/ob-attachment.txt`;
      await withHybridOceanBaseMongoRuntime(async () => {
        await injectRepo(S3TtlRepoToken).create({
          minioKey: obChatFileKey,
          bucketName: S3Buckets.private,
          expiredTime: new Date(Date.now() + 60_000)
        });

        const obTextChatId = createEntityId();
        const obTextTxCalls = await runChatRound({
          chatId: obTextChatId,
          dataId: createEntityId(),
          value: [{ text: { content: 'hello' } }]
        });
        assertChatRoundTxCalls(obTextTxCalls, { expectS3Ttl: false, expectHybridOb: true });
        expect(
          await injectRepo(ChatItemRepoToken).countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: obTextChatId
          })
        ).toBe(2);
        expect(await countChatItemDocs({ chatId: obTextChatId })).toBe(0);

        const obFileChatId = createEntityId();
        const obFileTxCalls = await runChatRound({
          chatId: obFileChatId,
          dataId: createEntityId(),
          value: [
            {
              file: {
                type: ChatFileTypeEnum.file,
                name: 'ob-attachment.txt',
                url: '',
                key: obChatFileKey
              }
            }
          ]
        });
        assertChatRoundTxCalls(obFileTxCalls, { expectS3Ttl: true, expectHybridOb: true });
        expect(
          await injectRepo(ChatItemRepoToken).countByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId: obFileChatId
          })
        ).toBe(2);
        expect(await countChatItemDocs({ chatId: obFileChatId })).toBe(0);
        await expect(
          injectRepo(S3TtlRepoToken).findPendingKeys({
            bucketName: S3Buckets.private,
            keys: [obChatFileKey]
          })
        ).resolves.toEqual([]);
      });
    }

    const mongoTextChatId = createEntityId();
    const mongoTextTxCalls = await runChatRound({
      chatId: mongoTextChatId,
      dataId: createEntityId(),
      value: [{ text: { content: 'hello' } }]
    });
    assertChatRoundTxCalls(mongoTextTxCalls, { expectS3Ttl: false, expectHybridOb: false });
    expect(await countChatItemDocs({ chatId: mongoTextChatId })).toBe(2);

    const mongoFileChatId = createEntityId();
    const mongoFileTxCalls = await runChatRound({
      chatId: mongoFileChatId,
      dataId: createEntityId(),
      value: [
        {
          file: {
            type: ChatFileTypeEnum.file,
            name: 'attachment.txt',
            url: '',
            key: chatFileKey
          }
        }
      ]
    });
    assertChatRoundTxCalls(mongoFileTxCalls, { expectS3Ttl: true, expectHybridOb: false });
    expect(await countChatItemDocs({ chatId: mongoFileChatId })).toBe(2);
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [chatFileKey]
      })
    ).resolves.toEqual([]);
  });

  it('preloads synonym version outside self-started transactions without declaring synonym repos', async () => {
    const { teamId, tmbId, datasetId, dataset } = await createTestDataset();

    const [collection] = await createCollections({
      collections: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'synonym-preload-target',
          type: DatasetCollectionTypeEnum.virtual
        }
      ]
    });
    const defaults = getModelTestDefaults();
    const prevEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
    const events: string[] = [];
    const { calls: txCalls, original: origRunInTransaction } = spyOnRunInTransaction((phase) => {
      events.push(`tx-${phase}`);
    });
    const synonymSpy = vi
      .spyOn(synonymService, 'getDatasetSynonymTransformContext')
      .mockImplementation(async () => {
        events.push('synonym-read');
        return {
          version: 7,
          transformText: (text: string) => text,
          isCurrent: async () => true
        };
      });

    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    try {
      const appendRes = await appendDatasetIndexTraining({
        teamId,
        tmbId,
        datasetId,
        collectionId: String(collection._id),
        vectorModelId: defaults.embedding!.modelId,
        agentModelId: defaults.llm!.modelId,
        data: [{ q: 'synonym chunk' }]
      });
      expect(appendRes.insertLen).toBe(1);
      expect(synonymSpy).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['synonym-read', 'tx-start', 'tx-body-start', 'tx-body-end']);
      expect(txCalls[0]?.repos).toEqual(
        expect.arrayContaining([DatasetCollectionRepoToken, DatasetDataRepoToken])
      );
      expect(txCalls[0]?.repos).not.toContain(DatasetSynonymRepoToken);
      expect(txCalls[0]?.repos).not.toContain(DatasetSynonymMappingRepoToken);
      const savedAppendDoc = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: new Types.ObjectId(appendRes.dataIds[0]) });
      expect(savedAppendDoc?.synonymVersion).toBe(7);

      events.length = 0;
      txCalls.length = 0;
      synonymSpy.mockClear();

      const createRes = await createCollectionAndInsertData({
        dataset,
        rawText: 'plain text with synonym preload',
        createCollectionParams: {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.virtual,
          name: 'synonym-preload-collection',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
          chunkTriggerMinSize: 1000,
          chunkSettingMode: ChunkSettingModeEnum.auto,
          chunkSplitMode: DataChunkSplitModeEnum.paragraph,
          chunkSize: 1024,
          indexSize: 512,
          customPdfParse: false
        }
      });
      expect(createRes.results.insertLen).toBe(1);
      expect(synonymSpy).toHaveBeenCalledTimes(1);
      expect(events.slice(-4)).toEqual([
        'synonym-read',
        'tx-start',
        'tx-body-start',
        'tx-body-end'
      ]);
      expect(txCalls.at(-1)?.repos).toEqual(
        expect.arrayContaining([DatasetCollectionRepoToken, DatasetDataRepoToken])
      );
      expect(txCalls.at(-1)?.repos).not.toContain(DatasetSynonymRepoToken);
      expect(txCalls.at(-1)?.repos).not.toContain(DatasetSynonymMappingRepoToken);
      const savedCreatedDoc = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ collectionId: new Types.ObjectId(createRes.collectionId) });
      expect(savedCreatedDoc?.synonymVersion).toBe(7);

      // 外部 tx 回调显式传入 synonymVersion 时沿用该值，不再访问同义词仓储。
      synonymSpy.mockClear();
      const externalTxRes = await origRunInTransaction(
        (tx) =>
          appendDatasetIndexTraining(
            {
              teamId,
              tmbId,
              datasetId,
              collectionId: String(collection._id),
              vectorModelId: defaults.embedding!.modelId,
              agentModelId: defaults.llm!.modelId,
              synonymVersion: 9,
              data: [{ q: 'external tx synonym chunk' }]
            },
            tx
          ),
        { repos: resolveAppendDatasetIndexTrainingTxRepos({ hasWork: true, hasS3Ttl: false }) }
      );
      expect(externalTxRes.insertLen).toBe(1);
      expect(synonymSpy).not.toHaveBeenCalled();
      const savedExternalDoc = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: new Types.ObjectId(externalTxRes.dataIds[0]) });
      expect(savedExternalDoc?.synonymVersion).toBe(9);

      // 外部 tx 回调未显式传入 synonymVersion 时仍须预读并持久化 synonymVersion（导出契约等价）。
      synonymSpy.mockClear();
      const externalTxPreloadAppend = await origRunInTransaction(
        (tx) =>
          appendDatasetIndexTraining(
            {
              teamId,
              tmbId,
              datasetId,
              collectionId: String(collection._id),
              vectorModelId: defaults.embedding!.modelId,
              agentModelId: defaults.llm!.modelId,
              data: [{ q: 'external tx preloaded synonym chunk' }]
            },
            tx
          ),
        { repos: resolveAppendDatasetIndexTrainingTxRepos({ hasWork: true, hasS3Ttl: false }) }
      );
      expect(externalTxPreloadAppend.insertLen).toBe(1);
      expect(synonymSpy).toHaveBeenCalledTimes(1);
      const savedExternalPreloadAppend = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ _id: new Types.ObjectId(externalTxPreloadAppend.dataIds[0]) });
      expect(savedExternalPreloadAppend?.synonymVersion).toBe(7);

      synonymSpy.mockClear();
      const externalTxPreloadCreate = await origRunInTransaction(
        (tx) =>
          createCollectionAndInsertData({
            dataset,
            rawText: 'external tx create collection with synonym preload',
            createCollectionParams: {
              teamId,
              tmbId,
              datasetId,
              type: DatasetCollectionTypeEnum.virtual,
              name: 'synonym-external-tx-collection',
              trainingType: DatasetCollectionDataProcessModeEnum.chunk,
              chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
              chunkTriggerMinSize: 1000,
              chunkSettingMode: ChunkSettingModeEnum.auto,
              chunkSplitMode: DataChunkSplitModeEnum.paragraph,
              chunkSize: 1024,
              indexSize: 512,
              customPdfParse: false
            },
            tx
          }),
        {
          repos: resolveCreateCollectionAndInsertTxRepos({
            datasetId,
            trainingMode: TrainingModeEnum.chunk
          })
        }
      );
      expect(externalTxPreloadCreate.results.insertLen).toBe(1);
      expect(synonymSpy).toHaveBeenCalledTimes(1);
      const savedExternalPreloadCreate = await connectionMongo.connection
        .collection('dataset_datas')
        .findOne({ collectionId: new Types.ObjectId(externalTxPreloadCreate.collectionId) });
      expect(savedExternalPreloadCreate?.synonymVersion).toBe(7);
    } finally {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: prevEnabled });
    }
  });

  it('syncCollection statically declares S3TtlRepoToken on revert parse and fails closed before callback in hybrid mode', async () => {
    const { teamId, tmbId, datasetId, dataset } = await createTestDataset();
    const rawText = 'matched-sync-body';
    const rawTextHash = hashStr(rawText);
    const revertRawTextS3Key = `dataset/${datasetId}/revert-parse-source.txt`;
    const usageId = createEntityId();

    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'sync-static-repos-target',
          nameSortKey: buildDatasetCollectionNameSortKey('sync-static-repos-target'),
          type: DatasetCollectionTypeEnum.link,
          rawLink: 'https://example.com/static-repos',
          hashRawText: rawTextHash,
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active', rawTextS3Key: revertRawTextS3Key }
          }
        }
      ]
    });
    const collectionId = String(collection._id);

    const { calls: txCalls } = spyOnRunInTransaction();

    // 混合模式下：静态声明 S3TtlRepoToken，在进入回调前 fail-closed 拒绝，零 Mongo 写入。
    await withHybridOceanBaseMongoRuntime(async () => {
      await expect(
        syncCollection(
          {
            ...collection,
            dataset
          },
          { prefetchedSource: { rawText } }
        )
      ).rejects.toThrow(DbConfigurationError);
    });
    expect(txCalls).toHaveLength(1);
    expect(txCalls[0]?.repos).toContain(S3TtlRepoToken);
    expect(txCalls[0]?.callbackRan).toBe(false);

    // 纯 Mongo 模式下：单次事务完成撤销并登记 TTL。
    txCalls.length = 0;
    await syncCollection(
      {
        ...collection,
        dataset
      },
      { prefetchedSource: { rawText } }
    );
    expect(txCalls).toHaveLength(1);
    expect(txCalls[0]?.repos).toContain(S3TtlRepoToken);
    expect(txCalls[0]?.callbackRan).toBe(true);
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [revertRawTextS3Key]
      })
    ).resolves.toEqual([revertRawTextS3Key]);
    expect(
      await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId })
    ).not.toBeNull();
  });
});
