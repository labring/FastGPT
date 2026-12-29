import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetParseChunkRepoToken } from '@fastgpt/dal/db/repos/datasetParseChunk/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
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
import { spyOnRunInTransaction, spyOnWithMongoCommitTimeout } from '@test/utils/dalTransactionSpy';
import {
  createHybridOceanBaseRuntime,
  defaultHybridMockOceanBaseResponder
} from '@test/utils/hybridOceanBaseMongoFixture';
import { countDatasetDataDocs, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';

const boundaryTables = [
  's3_ttls',
  'app_chat_logs',
  'chats',
  'chatitems',
  'chat_item_responses',
  'chat_checkpoints',
  'chat_subagent_items',
  'resource_permissions',
  'system_moderation_plugins',
  'team_members',
  'datasets',
  'dataset_ancestors',
  'dataset_collections',
  'dataset_collection_tag_values',
  'dataset_datas',
  'dataset_data_indexes',
  'dataset_qa_trainings',
  'vector_tasks'
] as const;
const boundaryDdls = boundaryTables.map((table) => {
  const tableHeader = new RegExp(`CREATE TABLE IF NOT EXISTS \`${table}\`\\s*\\(`);
  const matched = coreOceanBaseDdls.find((ddl) => tableHeader.test(ddl));
  if (!matched) {
    throw new Error(`Missing OceanBase DDL for table: ${table}`);
  }
  return matched;
});
const hybridRuntime = createHybridOceanBaseRuntime({
  tables: boundaryTables,
  ddls: boundaryDdls
});
const withHybridOceanBaseMongoRuntime = hybridRuntime.withHybridRuntime;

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
  beforeAll(() => hybridRuntime.setup(), 60_000);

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
    await hybridRuntime.ensureMongoRuntime();
  });

  afterAll(() => hybridRuntime.teardown(), 60_000);

  it('createCollections omits S3TtlRepoToken for folders and declares it for authorized S3 files', async () => {
    const { teamId, tmbId, datasetId } = await createTestDataset();
    const ownFileKey = `dataset/${datasetId}/owned-source.pdf`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: ownFileKey,
      bucketName: S3Buckets.private,
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(
      async (ctx) => {
        if (ctx.isRealOceanBase) {
          await injectRepo(TeamMemberRepoToken).create({
            data: {
              _id: tmbId,
              teamId,
              userId: createEntityId(),
              status: TeamMemberStatusEnum.active
            }
          });
          const defaults = getModelTestDefaults();
          await injectRepo(DatasetRepoToken).create({
            data: {
              _id: datasetId,
              teamId,
              tmbId,
              name: 's3-ttl-boundary-dataset',
              agentModelId: defaults.llm!.modelId,
              vectorModelId: defaults.embedding!.modelId
            }
          });
        }
        // 1. OB-14 + OB-19 后目录创建仅依赖 [DatasetCollection, Dataset, ResourcePermission]（全 OB），直接走 OceanBase 且省略 S3TtlRepoToken。
        await createCollections({
          collections: [
            {
              teamId,
              tmbId,
              datasetId,
              name: 'hybrid-folder',
              type: DatasetCollectionTypeEnum.folder
            }
          ]
        });
        expect(txCalls[0]?.callbackRan).toBe(true);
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

        // 2. 携带自有 S3 文件的集合声明 S3TtlRepoToken；OB-14 + OB-19 后涉及仓储均支持 OceanBase，直接走 OceanBase 且零 Mongo 写入。
        await createCollections({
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
        });
        expect(txCalls[1]?.callbackRan).toBe(true);
        expect(txCalls[1]?.options).not.toHaveProperty('dialect');
        expect(txCalls[1]?.repos).toContain(S3TtlRepoToken);
        expect(
          await connectionMongo.connection.collection('dataset_collections').countDocuments({
            datasetId: new Types.ObjectId(datasetId),
            name: 'hybrid-s3-file'
          })
        ).toBe(0);
      },
      (query) => {
        const sqlLower = query.sql.trimStart().toLowerCase();
        if (sqlLower.startsWith('select') && query.sql.includes('`team_members`')) {
          return { rows: [{ _id: tmbId }] };
        }
        if (sqlLower.startsWith('select') && query.sql.includes('`datasets`')) {
          return {
            rows: [
              {
                _id: datasetId,
                team_id: teamId,
                collection_permission_enabled: 0,
                collection_permission_task_enable: null,
                rebuild_task_run_id: null
              }
            ]
          };
        }
        return defaultHybridMockOceanBaseResponder(query);
      }
    );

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
      const resolved = spyOnWithMongoCommitTimeout();
      try {
        // 1. needsParse 的 link 集合无 S3 fileId：OB-12 后 Usage/UsageItem 已支持 OceanBase，预检不再混库拒绝，
        //    省略 S3TtlRepoToken 直接路由 OceanBase；因数据集仅在 Mongo 种子中，事务回调内会按 OB 主库报 unExistDataset 且零 Mongo 写入。
        const linkStart = txCalls.length;
        const linkResolveStart = resolved.calls.length;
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
        ).rejects.toBe(DatasetErrEnum.unExist);
        const linkCreateResolves = resolved.calls
          .slice(linkResolveStart)
          .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
        expect(linkCreateResolves).toHaveLength(1);
        expect(linkCreateResolves[0]?.error).toBeUndefined();
        expect(linkCreateResolves[0]?.repos).toContain(ResourcePermissionRepoToken);
        expect(linkCreateResolves[0]?.repos).not.toContain(S3TtlRepoToken);
        const linkTxs = txCalls
          .slice(linkStart)
          .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
        expect(linkTxs).toHaveLength(1);
        expect(linkTxs[0]!.callbackRan).toBe(true);
        expect(linkTxs[0]!.error).toBe(DatasetErrEnum.unExist);
        expect(linkTxs[0]!.repos).not.toContain(S3TtlRepoToken);

        // 2. 纯文本 virtual 集合：OB-19/OB-20 后涉及仓储均已支持 OceanBase，省略 S3TtlRepoToken 直接路由 OceanBase；
        //    数据集未在 OB 种子时事务回调按主库报 unExistDataset，零 Mongo 写入。
        const textStart = txCalls.length;
        const textResolveStart = resolved.calls.length;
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
        ).rejects.toBe(DatasetErrEnum.unExist);
        const textCreateResolves = resolved.calls
          .slice(textResolveStart)
          .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
        expect(textCreateResolves).toHaveLength(1);
        expect(textCreateResolves[0]?.error).toBeUndefined();
        expect(textCreateResolves[0]?.repos).toContain(ResourcePermissionRepoToken);
        expect(textCreateResolves[0]?.repos).toContain(DatasetDataRepoToken);
        expect(textCreateResolves[0]?.repos).not.toContain(S3TtlRepoToken);
        const textCreateTxs = txCalls
          .slice(textStart)
          .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
        expect(textCreateTxs).toHaveLength(1);
        expect(textCreateTxs[0]?.callbackRan).toBe(true);
        expect(textCreateTxs[0]?.error).toBe(DatasetErrEnum.unExist);
        expect(textCreateTxs[0]?.repos).not.toContain(S3TtlRepoToken);

        // 3. 携带 S3 fileId 的集合：OB-12 后涉及仓储均已支持 OceanBase，声明 S3TtlRepoToken 并进入 OB 事务；
        //    数据集未在 OB 种子时事务回调按主库报 unExistDataset，零 Mongo 写入。
        const fileFailStart = txCalls.length;
        const fileResolveStart = resolved.calls.length;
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
        ).rejects.toBe(DatasetErrEnum.unExist);
        const fileResolves = resolved.calls.slice(fileResolveStart);
        const fileResolve = fileResolves.find((call) => call.repos.includes(S3TtlRepoToken));
        expect(fileResolve).toBeDefined();
        expect(fileResolve?.error).toBeUndefined();
        expect(fileResolve?.repos).toContain(DatasetCollectionRepoToken);
        const fileTxs = txCalls
          .slice(fileFailStart)
          .filter((call) => call.repos.includes(S3TtlRepoToken));
        expect(fileTxs).toHaveLength(1);
        expect(fileTxs[0]!.callbackRan).toBe(true);
        expect(fileTxs[0]!.error).toBe(DatasetErrEnum.unExist);

        // 4. 携带分块内嵌 S3 图片的集合：OB-19/OB-20 后涉及仓储均已支持 OceanBase，声明 S3TtlRepoToken 并进入 OB 事务；
        //    数据集未在 OB 种子时事务回调按主库报 unExistDataset，零 Mongo 写入。
        const chunkImgFailStart = txCalls.length;
        const chunkImgResolveStart = resolved.calls.length;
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
        ).rejects.toBe(DatasetErrEnum.unExist);
        const chunkImgResolves = resolved.calls.slice(chunkImgResolveStart);
        const chunkImgResolve = chunkImgResolves.find((call) =>
          call.repos.includes(S3TtlRepoToken)
        );
        expect(chunkImgResolve).toBeDefined();
        expect(chunkImgResolve?.error).toBeUndefined();
        expect(chunkImgResolve?.repos).toContain(DatasetCollectionRepoToken);
        const chunkImgTxs = txCalls
          .slice(chunkImgFailStart)
          .filter((call) => call.repos.includes(S3TtlRepoToken));
        expect(chunkImgTxs).toHaveLength(1);
        expect(chunkImgTxs[0]?.callbackRan).toBe(true);
        expect(chunkImgTxs[0]?.error).toBe(DatasetErrEnum.unExist);
        expect(
          await connectionMongo.connection.collection('dataset_collections').countDocuments({
            datasetId: new Types.ObjectId(datasetId),
            name: { $in: ['hybrid-file-fail', 'hybrid-chunk-img-fail'] }
          })
        ).toBe(0);
      } finally {
        resolved.restore();
      }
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

    const plainTextOk = await createCollectionAndInsertData({
      dataset,
      rawText: 'plain text content without s3 images',
      createCollectionParams: {
        ...baseCollectionParams,
        type: DatasetCollectionTypeEnum.virtual,
        name: 'mongo-plain-text-ok'
      }
    });
    expect(plainTextOk.results.insertLen).toBe(1);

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

    await withHybridOceanBaseMongoRuntime(async ({ isRealOceanBase, mockQueries }) => {
      // PR OB-20 后 DatasetDataRepoToken 与 S3TtlRepoToken 均已支持 OceanBase，混合模式下纯文本与带图均在同一 OceanBase 事务内提交。
      const textIds = await createPendingDatasetData({
        scope,
        data: [{ q: 'text-only chunk' }],
        indexStatus: DatasetDataIndexStageEnum.index
      });
      expect(textIds).toHaveLength(1);
      expect(txCalls[0]?.repos).toEqual([DatasetDataRepoToken]);
      expect(txCalls[0]?.callbackRan).toBe(true);
      if (isRealOceanBase) {
        expect(await injectRepo(DatasetDataRepoToken).findById({ id: textIds[0]! })).toMatchObject({
          q: 'text-only chunk'
        });
      }

      const obImageKey = `dataset/${datasetId}/ob-pending-img.png`;
      await injectRepo(S3TtlRepoToken).create({
        minioKey: obImageKey,
        bucketName: S3Buckets.private,
        expiredTime: new Date(Date.now() + 60_000)
      });
      const obImageIds = await createPendingDatasetData({
        scope,
        data: [{ q: '', imageId: obImageKey }],
        indexStatus: DatasetDataIndexStageEnum.imageParse
      });
      expect(obImageIds).toHaveLength(1);
      expect(txCalls[1]?.repos).toEqual([DatasetDataRepoToken, S3TtlRepoToken]);
      expect(txCalls[1]?.callbackRan).toBe(true);
      if (isRealOceanBase) {
        await expect(
          injectRepo(S3TtlRepoToken).findPendingKeys({
            bucketName: S3Buckets.private,
            keys: [obImageKey]
          })
        ).resolves.toEqual([]);
      } else {
        expect(
          mockQueries.some(
            (query) =>
              query.sql.toLowerCase().includes('insert') && query.sql.includes('`dataset_datas`')
          )
        ).toBe(true);
        expect(
          mockQueries.some(
            (query) => query.sql.toLowerCase().includes('delete') && query.sql.includes('`s3_ttls`')
          )
        ).toBe(true);
      }
      expect(await countDatasetDataDocs({ collectionId })).toBe(0);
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

  it('markCollectionsForDeletion and cleanupDeletedCollections use OceanBase in hybrid mode and clean up in pure Mongo mode', async () => {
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
      // markCollectionsForDeletion 仅声明 [DatasetCollectionRepoToken, S3TtlRepoToken]，已全部具备 OB 能力，直接走 OceanBase。
      const markStart = txCalls.length;
      await markCollectionsForDeletion({ teamId, datasetId, collectionIds: [collectionId] });
      expect(txCalls.slice(markStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(true);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect(txCalls.at(-1)?.options).not.toHaveProperty('timeoutScope');
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })
      ).toBeNull();
    });

    await markCollectionsForDeletion({ teamId, datasetId, collectionIds: [collectionId] });
    expect(await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })).toBeNull();

    await withHybridOceanBaseMongoRuntime(async () => {
      const resolved = spyOnWithMongoCommitTimeout();
      try {
        const cleanupStart = txCalls.length;
        await cleanupDeletedCollections({ teamId, datasetId });
        expect(resolved.calls).toHaveLength(1);
        expect(resolved.calls[0].error).toBeUndefined();
        const cleanupTxs = txCalls.slice(cleanupStart);
        expect(cleanupTxs).toHaveLength(1);
        expect(cleanupTxs[0].callbackRan).toBe(true);
        expect(cleanupTxs[0].repos).toEqual(
          expect.arrayContaining([DatasetParseChunkRepoToken, S3TtlRepoToken])
        );
        expect(cleanupTxs[0].options).not.toHaveProperty('timeoutScope');
        expect(await countDatasetDataDocs({ collectionId })).toBe(1);
      } finally {
        resolved.restore();
      }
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
    if (hybridRuntime.isRealOceanBase()) {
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
      // Mongo 事务在集合索引就绪竞争时可能由驱动对单次回调做瞬态重试；断言同义词预读仅一次且发生在事务开始前。
      const expectSynonymPreloadBeforeTransaction = (recorded: string[]) => {
        const synonymIndex = recorded.lastIndexOf('synonym-read');
        expect(synonymIndex).toBeGreaterThanOrEqual(0);
        const tail = recorded.slice(synonymIndex);
        expect(tail[0]).toBe('synonym-read');
        expect(tail[1]).toBe('tx-start');
        const bodyEvents = tail.slice(2);
        expect(bodyEvents.length).toBeGreaterThanOrEqual(2);
        expect(
          bodyEvents.every((phase) => phase === 'tx-body-start' || phase === 'tx-body-end')
        ).toBe(true);
        expect(bodyEvents[0]).toBe('tx-body-start');
        expect(bodyEvents.at(-1)).toBe('tx-body-end');
      };
      expectSynonymPreloadBeforeTransaction(events);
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
      expectSynonymPreloadBeforeTransaction(events);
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

  it('syncCollection statically declares S3TtlRepoToken on revert parse and routes through OceanBase in hybrid mode', async () => {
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

    const mockSyncCollectionRow = {
      _id: collectionId,
      parent_id: null,
      team_id: teamId,
      tmb_id: tmbId,
      dataset_id: datasetId,
      type: DatasetCollectionTypeEnum.link,
      name: collection.name,
      tags_json: JSON.stringify([]),
      create_time: collection.createTime,
      update_time: collection.updateTime,
      file_id: null,
      chunk_image_prefix_id: null,
      raw_link: 'https://example.com/static-repos',
      api_file_id: null,
      external_file_id: null,
      external_file_url: null,
      raw_text_length: null,
      hash_raw_text: rawTextHash,
      parse_incomplete: null,
      metadata_json: JSON.stringify({}),
      forbid: null,
      inherit_permission: 1,
      custom_pdf_parse: null,
      api_file_parent_id: null,
      sync_children: null,
      training_status: 'active',
      training_paused_at: null,
      training_revision: 1,
      training_run_id: null,
      training_usage_id: usageId,
      training_parse_status: 'active',
      training_parse_run_id: null,
      training_parse_clear_before_promote: null,
      training_parse_next_promote_seq: null,
      training_parse_raw_text_s3_key: revertRawTextS3Key,
      training_json: JSON.stringify({
        status: 'active',
        usageId,
        revision: 1,
        parse: { status: 'active', rawTextS3Key: revertRawTextS3Key }
      }),
      training_type: null,
      chunk_trigger_type: null,
      chunk_trigger_min_size: null,
      data_enhance_collection_name: null,
      image_index: null,
      auto_indexes: null,
      index_prefix_title: null,
      chunk_setting_mode: null,
      chunk_split_mode: null,
      paragraph_chunk_ai_mode: null,
      paragraph_chunk_deep: null,
      paragraph_chunk_min_size: null,
      chunk_size: null,
      chunk_splitter: null,
      index_size: null,
      qa_prompt: null
    };

    // 混合模式下：OB-19/OB-20 后涉及仓储均已支持 OceanBase，静态声明 S3TtlRepoToken 直接路由 OceanBase 事务，不修改伴生 Mongo。
    const hybridResolved = spyOnWithMongoCommitTimeout();
    try {
      await withHybridOceanBaseMongoRuntime(
        async () => {
          await injectRepo(DatasetCollectionRepoToken).createMany({
            items: [
              {
                _id: collectionId,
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
          txCalls.length = 0;
          const resolveStart = hybridResolved.calls.length;
          const hybridSyncResult = await syncCollection(
            {
              ...collection,
              dataset
            },
            { prefetchedSource: { rawText } }
          );
          expect(hybridSyncResult).toBe('sameRaw');
          const syncResolve = hybridResolved.calls
            .slice(resolveStart)
            .find((call) => call.repos.includes(S3TtlRepoToken));
          expect(syncResolve).toBeDefined();
          expect(syncResolve?.error).toBeUndefined();
          expect(txCalls).toHaveLength(1);
          expect(txCalls[0]?.callbackRan).toBe(true);
          expect(txCalls[0]?.repos).toContain(S3TtlRepoToken);
        },
        (query) => {
          const sqlLower = query.sql.trimStart().toLowerCase();
          if (sqlLower.startsWith('select') && query.sql.includes('`dataset_collections`')) {
            return { rows: [mockSyncCollectionRow] };
          }
          return sqlLower.startsWith('select')
            ? { rows: [] }
            : { rows: [], numAffectedRows: BigInt(1) };
        }
      );
    } finally {
      hybridResolved.restore();
    }

    // 确认混合模式未改动伴生 Mongo 中的 S3 TTL 登记，随后纯 Mongo 模式下单次事务完成撤销并登记 TTL。
    await expect(
      injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [revertRawTextS3Key]
      })
    ).resolves.toEqual([]);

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
