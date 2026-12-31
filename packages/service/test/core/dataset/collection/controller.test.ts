import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetCollectionTypeEnum,
  DatasetCollectionDataProcessModeEnum,
  ChunkTriggerConfigTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import * as s3Utils from '@fastgpt/service/common/s3/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import type {
  BulkInsertCollectionDoc,
  BulkMoveCollectionParentItem,
  BulkUpdateCollectionParentItem
} from '@fastgpt/service/core/dataset/collection/controller';

const {
  mockCreateMany,
  mockFindExistingIds,
  mockFindParentLinkById,
  mockFindSubtreeNodeById,
  mockListSubtreeNodesByParent,
  mockListIdAndParentByIds,
  mockListMoveSourceStatesByIds,
  mockBulkUpdateParents,
  actualInjectRepo,
  mockCreateTrainingUsage,
  mockCreateTrainingUsages,
  mockEnqueueDatasetTrainingBatch,
  mockCreateOrGetCollectionTags,
  mockPermissionEnabled,
  mockFindByResource,
  mockFindByResourceIds,
  mockWriteResources,
  mockFindActiveMemberId
} = vi.hoisted(() => ({
  mockCreateMany: vi.fn(),
  mockFindExistingIds: vi.fn(),
  mockFindParentLinkById: vi.fn(),
  mockFindSubtreeNodeById: vi.fn(),
  mockListSubtreeNodesByParent: vi.fn(),
  mockListIdAndParentByIds: vi.fn(),
  mockListMoveSourceStatesByIds: vi.fn(),
  mockBulkUpdateParents: vi.fn(),
  actualInjectRepo: {
    current: undefined as typeof import('@fastgpt/dal/db/container').injectRepo | undefined
  },
  mockCreateTrainingUsage: vi.fn(),
  mockCreateTrainingUsages: vi.fn(),
  mockEnqueueDatasetTrainingBatch: vi.fn(),
  mockCreateOrGetCollectionTags: vi.fn(),
  mockPermissionEnabled: vi.fn(),
  mockFindByResource: vi.fn(),
  mockFindByResourceIds: vi.fn(),
  mockWriteResources: vi.fn(),
  mockFindActiveMemberId: vi.fn(async ({ id }: { id: string }) => id)
}));

// 开关要回查 dataset 文档、ACL 快照要读写 ResourcePermissionRepository：都是真库读写，且集合权限
// 生命周期本身由 support/permission 下的测试覆盖。此处只钉「批量路径有没有在**同一事务**里
// 初始化 ACL」，故替换掉这两处 IO。
vi.mock('@fastgpt/service/support/permission/collection/datasetSwitch', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDatasetCollectionPermissionEnabled: mockPermissionEnabled,
  lockDatasetCollectionPermissionState: mockPermissionEnabled
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  actualInjectRepo.current = actual.injectRepo;
  const withPerm = createDalRepoContainerMock({
    actual,
    tokenName: 'ResourcePermissionRepository',
    overrides: {
      findByResource: mockFindByResource,
      findByResourceIds: mockFindByResourceIds,
      replaceResources: mockWriteResources,
      insertResources: mockWriteResources
    }
  });
  const withTeamMember = createDalRepoContainerMock({
    actual: withPerm,
    tokenName: 'TeamMemberRepository',
    overrides: {
      findActiveIdByIdAndTeam: mockFindActiveMemberId
    }
  });
  return createDalRepoContainerMock({
    actual: withTeamMember,
    tokenName: 'DatasetCollectionRepository',
    overrides: {
      createMany: mockCreateMany,
      findExistingIds: mockFindExistingIds,
      findParentLinkById: mockFindParentLinkById,
      findSubtreeNodeById: mockFindSubtreeNodeById,
      listSubtreeNodesByParent: mockListSubtreeNodesByParent,
      listIdAndParentByIds: mockListIdAndParentByIds,
      listMoveSourceStatesByIds: mockListMoveSourceStatesByIds,
      bulkUpdateParents: mockBulkUpdateParents
    }
  });
});

// 标签解析要读写真库，且其正确性由上游标签模块自身测试覆盖；此处只钉「批量路径有没有把
// 解析结果写进 doc」，故直接 mock 掉解析结果
vi.mock('@fastgpt/service/core/dataset/collection/utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createOrGetCollectionTags: mockCreateOrGetCollectionTags
}));

// 配额检查要读真库（team_subscriptions），与 T2-10 的断言无关
vi.mock('@fastgpt/service/support/permission/teamLimit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkDatasetIndexLimit: vi.fn()
}));

// 批量创建的写入端口使用同一 session；Redis 投递在事务提交后发生。
vi.mock('@fastgpt/service/support/wallet/usage/controller', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createTrainingUsage: mockCreateTrainingUsage,
  createTrainingUsages: mockCreateTrainingUsages
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueDatasetTrainingBatch: mockEnqueueDatasetTrainingBatch
}));

// 模型目录依赖全局配置，测试环境无；给定句柄不影响 chunkSize/indexSize 的计算分支
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getTeamModelHandle: vi.fn(async () => ({
    getModelData: (
      _ref: unknown,
      options?: { type?: string; vision?: boolean; optional?: boolean }
    ) => {
      if (options?.vision) return undefined;
      if (options?.type === 'embedding') {
        return {
          modelId: 'embedding-model',
          config: { defaultToken: 100, maxToken: 100, weight: 0 }
        };
      }
      return {
        modelId: 'agent-model',
        config: { maxContext: 8000, maxResponse: 1000 }
      };
    }
  }))
}));

// 复用全局 logger mock，仅监听本文件需要断言的告警。
const mockWarn = vi.spyOn(getLogger(LogCategories.MODULE.DATASET), 'warn');

import {
  API_FILE_FILE_BATCH_SIZE,
  API_FILE_FOLDER_BATCH_SIZE,
  bulkInsertFolderCollections,
  bulkMoveCollectionsParent,
  bulkUpdateCollectionsParent,
  createCollections,
  createOneCollection,
  createApiFileCollectionsBatch,
  findCollectionAndAllChildren,
  formatCollectionParamsByDataset
} from '@fastgpt/service/core/dataset/collection/controller';
import { chunkAutoChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY
} from '@fastgpt/service/core/dataset/apiDataset/utils';
import { DatasetCollectionSchema } from '@fastgpt/global/core/dataset/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { createCollectionPermissionsBatch } from '@fastgpt/service/support/permission/collection/controller';

const teamId = 'team-1';
const tmbId = 'tmb-1';
const datasetId = 'dataset-1';

const createMockTx = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

/** 造 folder 骨架文档；_id 用真实 ObjectId 字符串，模拟调用方预生成、供后续节点引用 */
const makeDocs = (count: number): BulkInsertCollectionDoc[] =>
  Array.from({ length: count }, (_, i) => ({
    _id: createEntityId(),
    name: `folder-${i}`,
    type: DatasetCollectionTypeEnum.folder,
    apiFileId: `api-${i}`,
    apiFileParentId: null,
    parentId: null
  }));

/** 造层级校正项 */
const makeUpdates = (count: number): BulkUpdateCollectionParentItem[] =>
  Array.from({ length: count }, (_, i) => ({
    _id: `collection-${i}`,
    parentId: createEntityId(),
    apiFileParentId: `api-parent-${i}`
  }));

/** 造 ACL 迁移与层级校正的组合入参 */
const makeMoveItems = (count: number): BulkMoveCollectionParentItem[] =>
  Array.from({ length: count }, (_, i) => ({
    _id: `collection-${i}`,
    datasetId,
    type: DatasetCollectionTypeEnum.apiFile,
    inheritPermission: true,
    oldParentId: `old-parent-${i}`,
    newParentId: createEntityId(),
    apiFileParentId: `api-parent-${i}`
  }));

/** mock findExistingIds 返回已落库集合 ID */
const mockFindLanded = (landed: Array<{ _id: string }>) => {
  mockFindExistingIds.mockResolvedValue(landed.map((item) => item._id));
};

/** T2-10 用的最小 dataset / 文件入参（模型解析走真实实现，故只给必要字段） */
const makeDataset = (overrides: Record<string, unknown> = {}) =>
  ({ _id: datasetId, teamId, agentModel: 'a', embeddingModel: 'e', ...overrides }) as any;
const makeFile = (
  apiFileId: string
): Parameters<typeof createApiFileCollectionsBatch>[0]['files'][number] => ({
  name: apiFileId,
  apiFileId
});
const collectionParams = { teamId, tmbId, datasetId, type: DatasetCollectionTypeEnum.apiFile };

/** 批量写入测试的父目录已存在；真实目录归属和深度边界由 API/权限集成测试覆盖。 */
const mockParentFolder = (id: string) => {
  mockFindParentLinkById.mockResolvedValue({
    _id: id,
    parentId: null,
    type: DatasetCollectionTypeEnum.folder
  });
};

describe('findCollectionAndAllChildren', () => {
  beforeEach(() => vi.resetAllMocks());

  it('uses the root team and dataset scope at every descendant level', async () => {
    const root = { _id: 'root', datasetId };
    mockFindSubtreeNodeById.mockResolvedValue(root);
    mockListSubtreeNodesByParent
      .mockResolvedValueOnce([{ _id: 'child', datasetId }])
      .mockResolvedValueOnce([{ _id: 'grandchild', datasetId }])
      .mockResolvedValueOnce([]);

    await expect(findCollectionAndAllChildren({ teamId, collectionId: 'root' })).resolves.toEqual([
      root,
      { _id: 'child', datasetId },
      { _id: 'grandchild', datasetId }
    ]);
    expect(mockFindSubtreeNodeById).toHaveBeenCalledWith({
      id: 'root',
      teamId,
      view: 'idDataset'
    });
    expect(mockListSubtreeNodesByParent.mock.calls.map(([params]) => params)).toEqual([
      { teamId, datasetId, parentId: 'root', view: 'idDataset' },
      { teamId, datasetId, parentId: 'child', view: 'idDataset' },
      { teamId, datasetId, parentId: 'grandchild', view: 'idDataset' }
    ]);
  });

  it('rejects a missing or cross-team root before querying children', async () => {
    mockFindSubtreeNodeById.mockResolvedValue(null);
    await expect(findCollectionAndAllChildren({ teamId, collectionId: 'missing' })).rejects.toThrow(
      'Collection not found'
    );
    expect(mockListSubtreeNodesByParent).not.toHaveBeenCalled();
  });
});

describe('bulkInsertFolderCollections', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // 默认关闭态：本组用例断言的是 createMany 本身，ACL 写入由 T2-12 单独覆盖
    mockPermissionEnabled.mockResolvedValue(false);
  });

  it('600 条按批大小分两批写入并全部计入成功', async () => {
    const docs = makeDocs(600);
    docs[0].parentId = createEntityId();
    mockParentFolder(String(docs[0].parentId));
    mockCreateMany.mockResolvedValue([]);

    const result = await bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs });

    // 常量约定：folder 批 500，file 事务批 200
    expect(API_FILE_FOLDER_BATCH_SIZE).toBe(500);
    expect(API_FILE_FILE_BATCH_SIZE).toBe(200);
    expect(mockCreateMany).toHaveBeenCalledTimes(2);
    expect(mockCreateMany.mock.calls[0][0].items).toHaveLength(500);
    expect(mockCreateMany.mock.calls[1][0].items).toHaveLength(100);
    // 集合与 ACL 共享事务；恢复查询用于处理不确定提交结果，写入使用有序批次。
    expect(mockCreateMany.mock.calls[0][0]).toHaveProperty('tx');
    expect(mockCreateMany.mock.calls[0][0].items[0]).toMatchObject({ teamId, tmbId, datasetId });
    expect(result.successApiFileIds).toHaveLength(600);
    expect(result.failedApiFileIds).toEqual([]);
    expect(mockFindExistingIds).not.toHaveBeenCalled();
  });

  it('批失败后按 _id 回查，已落库项计入成功', async () => {
    const docs = makeDocs(600);
    mockCreateMany.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('batch failed'));
    mockFindLanded([{ _id: docs[500]._id }]);

    const result = await bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs });

    expect(mockFindExistingIds).toHaveBeenCalledTimes(1);
    expect(mockFindExistingIds).toHaveBeenCalledWith({
      teamId,
      ids: docs.slice(500).map((doc) => String(doc._id))
    });
    expect(result.successApiFileIds).toHaveLength(501);
    expect(result.successApiFileIds).toContain('api-500');
    expect(result.failedApiFileIds).toHaveLength(99);
    expect(result.failedApiFileIds).not.toContain('api-500');
    expect(
      mockWarn.mock.calls.filter(([message]) => !Object.is(message, 'Database transaction failed'))
    ).toHaveLength(1);
  });

  it('整批失败且回查为空时全部计入失败', async () => {
    const docs = makeDocs(10);
    mockCreateMany.mockRejectedValueOnce(new Error('write failed'));
    mockFindLanded([]);

    const result = await bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs });

    expect(result.successApiFileIds).toEqual([]);
    expect(result.failedApiFileIds).toEqual(docs.map((doc) => doc.apiFileId));
    expect(
      mockWarn.mock.calls.filter(([message]) => !Object.is(message, 'Database transaction failed'))
    ).toHaveLength(1);
  });

  it('空输入不触发 insertMany', async () => {
    const result = await bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs: [] });

    expect(mockCreateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ successApiFileIds: [], failedApiFileIds: [] });
  });

  it('回查失败时整批计入失败且不抛异常', async () => {
    const docs = makeDocs(10);
    const insertError = new Error('write failed');
    const recoveryError = new Error('mongo down');
    mockCreateMany.mockRejectedValueOnce(insertError);
    mockFindExistingIds.mockRejectedValue(recoveryError);

    await expect(bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs })).resolves.toEqual({
      successApiFileIds: [],
      failedApiFileIds: docs.map((doc) => doc.apiFileId)
    });
    expect(
      mockWarn.mock.calls.filter(([message]) => !Object.is(message, 'Database transaction failed'))
    ).toHaveLength(1);
    expect(mockWarn).toHaveBeenCalledWith(
      'Bulk insert folder batch failed and recovery query failed',
      expect.objectContaining({
        teamId,
        datasetId,
        batchSize: 10,
        error: insertError,
        recoveryError
      })
    );
  });

  it('传入外部 tx 时批失败直接抛出异常且不执行事务外回查', async () => {
    const docs = makeDocs(5);
    const externalTx = createMockTx();
    const txError = new Error('transient write conflict');
    mockCreateMany.mockRejectedValueOnce(txError);

    await expect(
      bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs, tx: externalTx })
    ).rejects.toThrow(txError);

    expect(mockCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        tx: externalTx
      })
    );
    expect(mockFindExistingIds).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('inheritPermission=false 的目录落库独立态，ACL 只有 owner', async () => {
    const [inherited, independent] = makeDocs(2);
    const docs: BulkInsertCollectionDoc[] = [
      inherited,
      { ...independent, inheritPermission: false }
    ];
    mockCreateMany.mockResolvedValue([]);
    mockPermissionEnabled.mockResolvedValue(true);
    // 父级快照非空才有判别力：继承态目录必须合并它，独立态目录必须无视它
    mockFindByResource.mockResolvedValue([{ tmbId: 'parent-tmb', permission: OwnerRoleVal }]);

    await bulkInsertFolderCollections({ teamId, tmbId, datasetId, docs });

    const { items: inserted, tx: createTx } = mockCreateMany.mock.calls[0][0];
    expect(inserted[1]).toMatchObject({ inheritPermission: false });
    // 未指定时保持 schema default（继承），不能顺手改成独立态
    expect(inserted[0].inheritPermission).not.toBe(false);

    expect(mockWriteResources).toHaveBeenCalledTimes(1);
    const call = mockWriteResources.mock.calls[0][0];
    expect(call.resourceType).toBe(PerResourceTypeEnum.collection);
    expect(call.tx).toBe(createTx);
    const collaboratorsOf = (id: string) =>
      call.resources.find((item: { resourceId: string }) => item.resourceId === id).collaborators;
    // 独立态：父级贡献不参与，只有 owner
    expect(collaboratorsOf(independent._id)).toEqual([
      expect.objectContaining({ tmbId, permission: OwnerRoleVal })
    ]);
    // 继承态：合并父级快照
    expect(collaboratorsOf(inherited._id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: 'parent-tmb' }),
        expect.objectContaining({ tmbId })
      ])
    );
    expect(collaboratorsOf(inherited._id)).toHaveLength(2);
  });
});

describe('bulkUpdateCollectionsParent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('一次 bulkWrite 完成 2 条层级校正', async () => {
    const updates = makeUpdates(2);
    updates[1] = { ...updates[1], parentId: null, apiFileParentId: null };
    mockBulkUpdateParents.mockResolvedValue({
      successIds: updates.map((item) => item._id),
      failedIds: [],
      matchedCount: 2
    });

    const result = await bulkUpdateCollectionsParent({ teamId, updates });

    expect(mockBulkUpdateParents).toHaveBeenCalledTimes(1);
    expect(mockBulkUpdateParents).toHaveBeenCalledWith({
      teamId,
      updates: [
        {
          id: updates[0]._id,
          parentId: String(updates[0].parentId),
          apiFileParentId: updates[0].apiFileParentId
        },
        {
          id: updates[1]._id,
          parentId: null,
          apiFileParentId: null
        }
      ],
      tx: undefined
    });
    expect(result.successIds).toEqual(updates.map((item) => item._id));
    expect(result.failedIds).toEqual([]);
    expect(result.matchedCount).toBe(2);
  });

  it.each([1, 0])('目标未完全命中或驱动省略计数时保留 matchedCount：%s', async (matchedCount) => {
    const updates = makeUpdates(3);
    // 3 条 op 只有 1 条命中（另外 2 条的 _id 已被删除/重建）
    mockBulkUpdateParents.mockResolvedValue({
      successIds: updates.map((item) => item._id),
      failedIds: [],
      matchedCount
    });

    const result = await bulkUpdateCollectionsParent({ teamId, updates });

    expect(result.matchedCount).toBe(matchedCount);
    expect(result.successIds).toEqual(updates.map((item) => item._id));
  });

  it('单条 _id cast 失败时未执行的 op 计入 failedIds 而非 successIds', async () => {
    const realRepo = actualInjectRepo.current!(DatasetCollectionRepoToken);
    const realTeamId = String(new Types.ObjectId());
    const [created] = await realRepo.createMany({
      items: [
        {
          teamId: realTeamId,
          tmbId: String(new Types.ObjectId()),
          datasetId: String(new Types.ObjectId()),
          type: DatasetCollectionTypeEnum.folder,
          name: 'folder-cast-failure',
          nameSortKey: buildDatasetCollectionNameSortKey('folder-cast-failure'),
          parentId: null
        }
      ]
    });
    const updates: BulkUpdateCollectionParentItem[] = [
      {
        _id: String(created._id),
        parentId: createEntityId(),
        apiFileParentId: 'api-parent-0'
      },
      { _id: 'collection-1', parentId: createEntityId(), apiFileParentId: 'api-parent-1' }
    ];
    // 委托真实仓储，走真实驱动语义（非法 ID 计入 failedIds 而不是 reject）
    mockBulkUpdateParents.mockImplementation((params) => realRepo.bulkUpdateParents(params));

    const result = await bulkUpdateCollectionsParent({ teamId: realTeamId, updates });

    expect(result.successIds).toEqual([String(created._id)]);
    expect(result.failedIds).toEqual(['collection-1']);
  });

  it.each(['previous-api-parent', null, undefined])(
    '移到远端根目录时清除旧父字段，兼容详情 schema：%s',
    async (previousApiFileParentId) => {
      const realRepo = actualInjectRepo.current!(DatasetCollectionRepoToken);
      const realTeamId = String(new Types.ObjectId());
      const [created] = await realRepo.createMany({
        items: [
          {
            teamId: realTeamId,
            tmbId: String(new Types.ObjectId()),
            datasetId: String(new Types.ObjectId()),
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'move-to-root',
            nameSortKey: buildDatasetCollectionNameSortKey('move-to-root'),
            parentId: String(new Types.ObjectId()),
            apiFileParentId: previousApiFileParentId ?? undefined
          }
        ]
      });
      if (previousApiFileParentId === null) {
        // 模拟早期层级校正写入的 null，验证再次同步可以恢复接口兼容性。
        await connectionMongo.connection
          .db!.collection('dataset_collections')
          .updateOne({ _id: new Types.ObjectId(created._id) }, { $set: { apiFileParentId: null } });
      }
      mockBulkUpdateParents.mockImplementation((params) => realRepo.bulkUpdateParents(params));

      const result = await bulkUpdateCollectionsParent({
        teamId: realTeamId,
        updates: [{ _id: String(created._id), parentId: null, apiFileParentId: null }]
      });
      const saved = await connectionMongo.connection
        .db!.collection('dataset_collections')
        .findOne({ _id: new Types.ObjectId(created._id) });

      expect(result).toEqual({ successIds: [String(created._id)], failedIds: [], matchedCount: 1 });
      expect(saved?.parentId).toBeNull();
      expect(saved).not.toHaveProperty('apiFileParentId');
      expect(
        DatasetCollectionSchema.shape.apiFileParentId.safeParse(saved?.apiFileParentId).success
      ).toBe(true);
    }
  );

  it('整体抛错时全部计入失败且不抛异常', async () => {
    const updates = makeUpdates(3);
    const bulkError = new Error('mongo down');
    mockBulkUpdateParents.mockRejectedValueOnce(bulkError);

    await expect(bulkUpdateCollectionsParent({ teamId, updates })).resolves.toEqual({
      successIds: [],
      failedIds: updates.map((item) => item._id),
      matchedCount: 0
    });
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0]).toEqual([
      'Bulk update collection parent failed',
      { teamId, count: 3, error: bulkError }
    ]);
  });

  it('空输入不触发 bulkWrite', async () => {
    const result = await bulkUpdateCollectionsParent({ teamId, updates: [] });

    expect(mockBulkUpdateParents).not.toHaveBeenCalled();
    expect(result).toEqual({ successIds: [], failedIds: [], matchedCount: 0 });
  });
});

describe('bulkMoveCollectionsParent', () => {
  it('空移动不执行 ACL 或 collection 写入', async () => {
    await expect(
      bulkMoveCollectionsParent({ teamId, items: [], tx: createMockTx() })
    ).resolves.toEqual({ successIds: [], failedIds: [], matchedCount: 0 });
    expect(mockBulkUpdateParents).not.toHaveBeenCalled();
    expect(mockWriteResources).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockPermissionEnabled.mockResolvedValue(true);
    mockFindByResource.mockResolvedValue([]);
    mockFindByResourceIds.mockResolvedValue([]);
    mockWriteResources.mockResolvedValue(undefined);
    mockListIdAndParentByIds.mockImplementation(async ({ ids }: { ids: readonly string[] }) =>
      ids.map((id) => ({
        _id: id,
        parentId: id.startsWith('collection-')
          ? `old-parent-${id.slice('collection-'.length)}`
          : null
      }))
    );
    mockListMoveSourceStatesByIds.mockImplementation(async ({ ids }: { ids: readonly string[] }) =>
      ids.map((id) => ({
        _id: id,
        parentId: id.startsWith('collection-')
          ? `old-parent-${id.slice('collection-'.length)}`
          : null,
        type: DatasetCollectionTypeEnum.apiFile,
        inheritPermission: true
      }))
    );
  });

  it('ACL 与 parentId 全部迁移成功时正常返回', async () => {
    const items = makeMoveItems(2);
    items[0] = { ...items[0], newParentId: null, apiFileParentId: null };
    mockBulkUpdateParents.mockResolvedValue({
      successIds: items.map((item) => item._id),
      failedIds: [],
      matchedCount: 2
    });

    await expect(bulkMoveCollectionsParent({ teamId, items, tx: createMockTx() })).resolves.toEqual(
      {
        successIds: items.map((item) => item._id),
        failedIds: [],
        matchedCount: 2
      }
    );
    expect(mockWriteResources).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'parentId 未完全命中或写入失败时抛错触发事务回滚：cast 失败=%s',
    async (castFailed) => {
      const items = makeMoveItems(2);
      mockBulkUpdateParents.mockResolvedValue({
        successIds: [items[0]._id],
        failedIds: castFailed ? [items[1]._id] : [],
        matchedCount: 1
      });

      await expect(
        bulkMoveCollectionsParent({ teamId, items, tx: createMockTx() })
      ).rejects.toThrow(
        `Bulk move collection parent failed: expected=2, matched=1, failed=${castFailed ? 1 : 0}`
      );
      expect(mockWriteResources).toHaveBeenCalledTimes(1);
    }
  );
});

describe('formatCollectionParamsByDataset', () => {
  it('旧 auto 模式转换为 chunk 并开启自动索引', async () => {
    const result = await formatCollectionParamsByDataset({
      dataset: makeDataset(),
      createCollectionParams: {
        ...collectionParams,
        trainingType: DatasetCollectionDataProcessModeEnum.auto
      }
    });
    expect(result.trainingType).toBe(DatasetCollectionDataProcessModeEnum.chunk);
    expect(result.formatCreateCollectionParams).toMatchObject({
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      autoIndexes: true,
      chunkSize: chunkAutoChunkSize,
      indexSize: 100
    });
  });

  it.each([
    { mode: DatasetCollectionDataProcessModeEnum.qa, keepChunk: true },
    { mode: DatasetCollectionDataProcessModeEnum.backup, keepChunk: false }
  ])('$mode 清理互斥字段，并保留该模式需要的参数', async ({ mode, keepChunk }) => {
    const { formatCreateCollectionParams: params } = await formatCollectionParamsByDataset({
      dataset: makeDataset(),
      createCollectionParams: {
        ...collectionParams,
        trainingType: mode,
        qaPrompt: '提取问答',
        chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
        chunkTriggerMinSize: 100,
        dataEnhanceCollectionName: true,
        imageIndex: true,
        autoIndexes: true,
        indexPrefixTitle: true
      }
    });
    for (const key of [
      'chunkTriggerType',
      'chunkTriggerMinSize',
      'dataEnhanceCollectionName',
      'imageIndex',
      'autoIndexes'
    ])
      expect(params).not.toHaveProperty(key);
    if (keepChunk) {
      expect(params).toMatchObject({ qaPrompt: '提取问答', chunkSize: 7000, indexSize: 100 });
    } else {
      for (const key of [
        'qaPrompt',
        'paragraphChunkAIMode',
        'paragraphChunkDeep',
        'paragraphChunkMinSize',
        'chunkSplitMode',
        'chunkSize',
        'chunkSplitter',
        'indexSize',
        'indexPrefixTitle'
      ])
        expect(params).not.toHaveProperty(key);
    }
  });

  it('template 保留 autoIndexes，清理分块与图片增强字段', async () => {
    const { formatCreateCollectionParams: params } = await formatCollectionParamsByDataset({
      dataset: makeDataset(),
      createCollectionParams: {
        ...collectionParams,
        trainingType: DatasetCollectionDataProcessModeEnum.template,
        qaPrompt: '提取问答',
        chunkTriggerType: ChunkTriggerConfigTypeEnum.minSize,
        chunkTriggerMinSize: 100,
        dataEnhanceCollectionName: true,
        imageIndex: true,
        autoIndexes: true,
        indexPrefixTitle: true
      }
    });
    expect(params.autoIndexes).toBe(true);
    for (const key of [
      'chunkTriggerType',
      'chunkTriggerMinSize',
      'dataEnhanceCollectionName',
      'imageIndex',
      'qaPrompt',
      'paragraphChunkAIMode',
      'paragraphChunkDeep',
      'paragraphChunkMinSize',
      'chunkSplitMode',
      'chunkSize',
      'chunkSplitter',
      'indexSize',
      'indexPrefixTitle'
    ])
      expect(params).not.toHaveProperty(key);
  });
});

describe('createApiFileCollectionsBatch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCreateTrainingUsages.mockImplementation(async ({ bills }: { bills: unknown[] }) =>
      bills.map((_, index) => `usage-${index + 1}`)
    );
    mockEnqueueDatasetTrainingBatch.mockResolvedValue(undefined);
    mockCreateMany.mockImplementation(async ({ items }: { items: unknown[] }) => items);
    mockPermissionEnabled.mockResolvedValue(false);
  });

  it('200 个同父级文件复用模型、标签和 ACL 计算，并按文档保存解析工作与账单', async () => {
    mockParentFolder('parent');
    const resolvedTags = [{ tagId: 'tag-id-1', value: ['t-1'] }];
    mockCreateOrGetCollectionTags.mockResolvedValue(resolvedTags);
    mockPermissionEnabled.mockResolvedValue(true);
    mockFindByResourceIds.mockResolvedValue([
      { resourceId: 'parent', tmbId: 'parent-owner', permission: OwnerRoleVal }
    ]);
    const files = Array.from({ length: 200 }, (_, index) => ({
      ...makeFile(`file-${index}`),
      parentId: 'parent'
    }));
    const externalTx = createMockTx();
    const result = await createApiFileCollectionsBatch({
      dataset: makeDataset(),
      files,
      createCollectionParams: { ...collectionParams, tags: ['t-1'] },
      tx: externalTx
    });
    expect(result.collectionIds).toHaveLength(200);
    expect(mockFindParentLinkById).toHaveBeenCalledTimes(1);
    expect(getTeamModelHandle).toHaveBeenCalledExactlyOnceWith({ teamId });
    expect(mockCreateOrGetCollectionTags).toHaveBeenCalledTimes(1);
    expect(mockCreateOrGetCollectionTags.mock.calls[0][0]).toMatchObject({ tags: ['t-1'] });
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    const { items: docs, tx: createTx } = mockCreateMany.mock.calls[0][0];
    for (const [index, doc] of docs.entries()) {
      expect(doc).toMatchObject({ indexSize: 100, chunkSize: chunkAutoChunkSize });
      expect(doc.tags).toEqual(resolvedTags);
      expect(doc.training).toEqual({
        status: 'active',
        usageId: `usage-${index + 1}`,
        revision: 1,
        parse: { status: 'active' }
      });
    }
    expect(mockPermissionEnabled).toHaveBeenCalledTimes(1);
    expect(mockFindByResourceIds).toHaveBeenCalledExactlyOnceWith({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: ['parent'],
      tx: externalTx
    });
    expect(mockFindByResource).not.toHaveBeenCalled();
    expect(mockWriteResources).toHaveBeenCalledTimes(1);
    expect(mockWriteResources.mock.calls[0][0].resources).toHaveLength(200);
    expect(mockCreateTrainingUsages).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bills: result.collectionIds.map((collectionId, index) => ({
          appName: files[index].name,
          trainingCollectionId: collectionId
        }))
      }),
      externalTx
    );
    expect(mockCreateTrainingUsages.mock.calls[0][1]).toBe(createTx);
    expect(mockEnqueueDatasetTrainingBatch).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '自开事务',
      useExternalTx: false
    },
    {
      name: '调用方持有事务',
      useExternalTx: true
    }
  ])('$name：按文档计费，投递由事务持有方负责', async ({ useExternalTx }) => {
    const externalTx = useExternalTx ? createMockTx() : undefined;
    mockPermissionEnabled.mockResolvedValue(true);
    mockFindByResource.mockResolvedValue([]);
    const result = await createApiFileCollectionsBatch({
      dataset: makeDataset(),
      files: [makeFile('first'), makeFile('second')],
      createCollectionParams: collectionParams,
      indexLimitEstimate: 0,
      tx: externalTx
    });
    expect(result.collectionIds).toHaveLength(2);
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    expect(mockWriteResources).toHaveBeenCalledTimes(1);
    const createTx = mockCreateMany.mock.calls[0][0].tx;
    if (externalTx) {
      expect(createTx).toBe(externalTx);
      expect(mockWriteResources.mock.calls[0][0].tx).toBe(externalTx);
    } else {
      expect(createTx).toBeDefined();
      expect(mockWriteResources.mock.calls[0][0].tx).toBe(createTx);
    }
    expect(mockCreateTrainingUsages).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bills: [
          { appName: 'first', trainingCollectionId: result.collectionIds[0] },
          { appName: 'second', trainingCollectionId: result.collectionIds[1] }
        ]
      }),
      expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
    );
    expect(mockCreateTrainingUsages.mock.calls[0][1]).toBe(createTx);
    if (externalTx) {
      expect(mockEnqueueDatasetTrainingBatch).not.toHaveBeenCalled();
    } else {
      expect(mockEnqueueDatasetTrainingBatch).toHaveBeenCalledExactlyOnceWith({
        teamId,
        collectionIds: result.collectionIds
      });
    }
  });

  it.each([
    { stage: 'bill', write: mockCreateTrainingUsages },
    { stage: 'collection', write: mockCreateMany },
    { stage: 'acl', write: mockWriteResources }
  ])('$stage 写入失败向事务调用方抛错，停止后续写入', async ({ stage, write }) => {
    const error = new Error(`${stage} failed`);
    mockPermissionEnabled.mockResolvedValue(true);
    mockFindByResource.mockResolvedValue([]);
    write.mockRejectedValueOnce(error);
    await expect(
      createApiFileCollectionsBatch({
        dataset: makeDataset(),
        files: [makeFile('f')],
        createCollectionParams: collectionParams,
        tx: createMockTx()
      })
    ).rejects.toBe(error);
    expect(mockEnqueueDatasetTrainingBatch).not.toHaveBeenCalled();
    if (stage === 'collection') expect(mockWriteResources).not.toHaveBeenCalled();
  });

  it('空文件不解析标签、不创建账单或队列', async () => {
    await expect(
      createApiFileCollectionsBatch({
        dataset: makeDataset(),
        files: [],
        createCollectionParams: collectionParams,
        tx: createMockTx()
      })
    ).resolves.toEqual({ collectionIds: [] });
    expect(mockCreateOrGetCollectionTags).not.toHaveBeenCalled();
    expect(mockCreateTrainingUsage).not.toHaveBeenCalled();
    expect(mockCreateTrainingUsages).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('file 的 inheritPermission 逐文件取值，缺省保持继承', async () => {
    mockPermissionEnabled.mockResolvedValue(true);
    // 父级快照非空才有判别力：继承态文件必须合并它，独立态文件必须无视它
    mockFindByResource.mockResolvedValue([{ tmbId: 'parent-tmb', permission: OwnerRoleVal }]);

    await createApiFileCollectionsBatch({
      dataset: makeDataset(),
      files: [
        { ...makeFile('f-selected'), inheritPermission: false },
        // 展开出的后代：调用方不标记，应保持继承
        makeFile('f-descendant')
      ],
      createCollectionParams: collectionParams,
      tx: createMockTx()
    });

    const { items: docs, tx: createTx } = mockCreateMany.mock.calls[0][0];
    expect(docs[0]).toMatchObject({ inheritPermission: false });
    expect(docs[1].inheritPermission).not.toBe(false);

    expect(mockWriteResources).toHaveBeenCalledTimes(1);
    const call = mockWriteResources.mock.calls[0][0];
    expect(call.tx).toBe(createTx);
    expect(call.resources.map((item: { resourceId: string }) => item.resourceId)).toEqual(
      docs.map((doc: { _id?: string }) => String(doc._id))
    );
    const collaboratorsOf = (id: unknown) =>
      call.resources.find((item: { resourceId: string }) => item.resourceId === String(id))
        .collaborators;
    // 独立态：父级贡献不参与，只有 owner
    expect(collaboratorsOf(docs[0]._id)).toEqual([
      expect.objectContaining({ tmbId, permission: OwnerRoleVal })
    ]);
    // 继承态：合并父级快照
    expect(collaboratorsOf(docs[1]._id)).toHaveLength(2);
  });

  it('批量落库按 dataset 补来源：调用方只给时间、或带着旧来源', async () => {
    await createApiFileCollectionsBatch({
      dataset: makeDataset({ apiDatasetServer: { apiServer: { baseUrl: 'https://api.example.com' } } }),
      files: [
        { ...makeFile('a'), metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: '123', other: 'keep' } },
        {
          ...makeFile('b'),
          metadata: {
            [API_FILE_UPDATE_TIME_METADATA_KEY]: '456',
            [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://old.example.com|'
          }
        }
      ],
      createCollectionParams: collectionParams,
      tx: createMockTx()
    });

    const { items: docs } = mockCreateMany.mock.calls[0][0];
    expect(docs[0].metadata).toEqual({
      other: 'keep',
      [API_FILE_UPDATE_TIME_METADATA_KEY]: '123',
      [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://api.example.com|'
    });
    expect(docs[1].metadata).toEqual({
      [API_FILE_UPDATE_TIME_METADATA_KEY]: '456',
      [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://api.example.com|'
    });
  });

  it('非自定义 provider 落库时剔除时间标记', async () => {
    await createApiFileCollectionsBatch({
      dataset: makeDataset(),
      files: [
        {
          ...makeFile('a'),
          metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: '123', other: 'keep' }
        }
      ],
      createCollectionParams: collectionParams,
      tx: createMockTx()
    });

    expect(mockCreateMany.mock.calls[0][0].items[0].metadata).toEqual({ other: 'keep' });
  });
});

describe('createCollections / createOneCollection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCreateMany.mockImplementation(async ({ items }: { items: unknown[] }) => items);
    mockPermissionEnabled.mockResolvedValue(false);
    mockFindActiveMemberId.mockImplementation(async ({ id }: { id: string }) => id);
  });

  it('空批次不解析标签、不读写 ACL 或创建集合', async () => {
    expect(await createCollections({ collections: [] })).toEqual([]);
    expect(mockCreateOrGetCollectionTags).not.toHaveBeenCalled();
    expect(mockPermissionEnabled).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('混合模式下无标签创建直接走 OceanBase，带旧版标签因混用 Mongo-only 仓储而在回调前 fail-closed', async () => {
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    const oceanBaseTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    const prevMongoUri = process.env.MONGODB_URI;
    process.env.MONGODB_URI = prevMongoUri || 'mongodb://127.0.0.1:27017/fastgpt';

    try {
      await closeDbRuntime();
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: oceanBaseTxSpy
      });

      await createCollections({
        collections: [{ ...collectionParams, name: 'tagless-mixed', tags: [] }]
      });
      expect(mockCreateOrGetCollectionTags).not.toHaveBeenCalled();
      expect(mockCreateMany).toHaveBeenCalledTimes(1);
      expect(oceanBaseTxSpy).toHaveBeenCalledTimes(1);
      mockCreateMany.mockClear();
      oceanBaseTxSpy.mockClear();

      await expect(
        createCollections({
          collections: [{ ...collectionParams, name: 'tagged-mixed', tags: ['mixed-tag'] }]
        })
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof DbConfigurationError &&
          error.message.includes('Cannot mix oceanbase-capable and mongo-only repositories')
      );
      expect(mockCreateOrGetCollectionTags).not.toHaveBeenCalled();
      expect(mockCreateMany).not.toHaveBeenCalled();
      expect(oceanBaseTxSpy).not.toHaveBeenCalled();
    } finally {
      if (prevMongoUri === undefined) {
        delete process.env.MONGODB_URI;
      } else {
        process.env.MONGODB_URI = prevMongoUri;
      }
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }
  });

  it('标签解析失败时不创建集合、ACL 或队列', async () => {
    const error = new Error('invalid tag');
    mockCreateOrGetCollectionTags.mockRejectedValueOnce(error);
    await expect(
      createCollections({
        collections: [{ ...collectionParams, name: 'tagged', tags: ['invalid'] }],
        tx: createMockTx()
      })
    ).rejects.toBe(error);
    expect(mockCreateMany).not.toHaveBeenCalled();
    expect(mockPermissionEnabled).not.toHaveBeenCalled();
  });

  it('不同团队的集合分别处理权限开关，避免混用快照', async () => {
    await createCollections({
      collections: [
        { ...collectionParams, name: 'one' },
        { ...collectionParams, name: 'two', teamId: 'other-team', datasetId: 'other-dataset' }
      ],
      tx: createMockTx()
    });
    expect(mockPermissionEnabled.mock.calls.map(([args]) => [args.teamId, args.datasetId])).toEqual(
      [
        [teamId, datasetId],
        ['other-team', 'other-dataset']
      ]
    );
  });

  it('单条创建共用批量落库，规范化根父级并忽略外部 _id，关闭态不读写 ACL', async () => {
    const injectedId = createEntityId();
    const input = { ...collectionParams, name: 'single', parentId: '', _id: injectedId };
    const collection = await createOneCollection(input);
    expect(String(collection._id)).not.toBe(String(injectedId));
    expect(collection).toMatchObject({ name: 'single', parentId: null });
    expect(mockPermissionEnabled).toHaveBeenCalledTimes(1);
    expect(mockFindByResource).not.toHaveBeenCalled();
    expect(mockFindByResourceIds).not.toHaveBeenCalled();
    expect(mockWriteResources).not.toHaveBeenCalled();
  });

  it('不同标签分组独立解析，相同标签只解析一次且不修改输入', async () => {
    mockCreateOrGetCollectionTags
      .mockResolvedValueOnce([{ tagId: 'first', value: ['a'] }])
      .mockResolvedValueOnce([{ tagId: 'second', value: ['b'] }]);
    const inputs = ['a', 'a', 'b'].map((tag, index) => ({
      ...collectionParams,
      name: String(index),
      tags: [tag]
    }));
    const result = await createCollections({ collections: inputs, tx: createMockTx() });
    expect(mockCreateOrGetCollectionTags).toHaveBeenCalledTimes(2);
    expect(result.map((item) => item.tags)).toEqual([
      [{ tagId: 'first', value: ['a'] }],
      [{ tagId: 'first', value: ['a'] }],
      [{ tagId: 'second', value: ['b'] }]
    ]);
    expect(inputs.map((item) => item.tags)).toEqual([['a'], ['a'], ['b']]);
  });

  it('同批父子节点在写入前拒绝，避免创建尚不存在的父级 ACL 快照', async () => {
    const parentId = createEntityId();
    await expect(
      createCollections({
        collections: [
          {
            ...collectionParams,
            name: 'parent',
            _id: parentId,
            type: DatasetCollectionTypeEnum.folder
          },
          { ...collectionParams, name: 'child', parentId: String(parentId) }
        ],
        tx: createMockTx()
      })
    ).rejects.toThrow('Collection batch parents must already exist');
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('权限关闭时独立态拒绝，只检查一次开关且不写 ACL', async () => {
    await expect(
      createCollections({
        collections: [{ ...collectionParams, name: 'independent', inheritPermission: false }],
        tx: createMockTx()
      })
    ).rejects.toBe(DatasetErrEnum.collectionPermissionDisabled);
    expect(mockPermissionEnabled).toHaveBeenCalledTimes(1);
    expect(mockWriteResources).not.toHaveBeenCalled();
  });

  it('自有文件 TTL 去重处理，外库 key 保持原状', async () => {
    const removeTTL = vi.spyOn(s3Utils, 'removeS3TTL').mockResolvedValue(undefined);
    const ownKey = `dataset/${datasetId}/file.pdf`;
    const tx = createMockTx();
    await createCollections({
      collections: [
        { ...collectionParams, name: 'first', fileId: ownKey },
        { ...collectionParams, name: 'second', fileId: ownKey },
        { ...collectionParams, name: 'foreign', fileId: 'dataset/another/file.pdf' }
      ],
      tx
    });
    expect(removeTTL).toHaveBeenCalledExactlyOnceWith({
      key: ownKey,
      bucketName: 'private',
      tx
    });
    removeTTL.mockRestore();
  });
});

describe('createCollectionPermissionsBatch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockPermissionEnabled.mockResolvedValue(true);
    mockFindByResourceIds.mockResolvedValue([]);
    mockFindByResource.mockResolvedValue([]);
  });

  it('空资源列表无需读取开关或写入 ACL', async () => {
    await createCollectionPermissionsBatch({ teamId, resources: [], tx: createMockTx() });
    expect(mockPermissionEnabled).not.toHaveBeenCalled();
    expect(mockWriteResources).not.toHaveBeenCalled();
  });

  it('全部为独立态时不读取父目录或知识库 ACL，不同 owner 的快照保持隔离', async () => {
    await createCollectionPermissionsBatch({
      teamId,
      resources: [
        { collectionId: 'first', datasetId, parentId: 'parent', tmbId, inheritPermission: false },
        {
          collectionId: 'second',
          datasetId,
          parentId: 'parent',
          tmbId: 'other-owner',
          inheritPermission: false
        }
      ],
      tx: createMockTx()
    });
    expect(mockFindByResourceIds).not.toHaveBeenCalled();
    expect(mockFindByResource).not.toHaveBeenCalled();
    expect(mockWriteResources.mock.calls[0][0].resources).toEqual([
      { resourceId: 'first', collaborators: [{ tmbId, permission: OwnerRoleVal }] },
      { resourceId: 'second', collaborators: [{ tmbId: 'other-owner', permission: OwnerRoleVal }] }
    ]);
  });

  it('同父级下不同 owner 保留自身 owner 与父级继承贡献，不互相成为 owner', async () => {
    mockFindByResourceIds.mockResolvedValue([
      { resourceId: 'parent', tmbId: 'parent-owner', permission: OwnerRoleVal }
    ]);
    await createCollectionPermissionsBatch({
      teamId,
      resources: [
        { collectionId: 'first', datasetId, parentId: 'parent', tmbId },
        { collectionId: 'second', datasetId, parentId: 'parent', tmbId: 'other-owner' }
      ],
      tx: createMockTx()
    });
    const snapshots = mockWriteResources.mock.calls[0][0].resources;
    expect(snapshots[0].collaborators).toContainEqual({ tmbId, permission: OwnerRoleVal });
    expect(snapshots[0].collaborators).not.toContainEqual({
      tmbId: 'other-owner',
      permission: OwnerRoleVal
    });
    expect(snapshots[1].collaborators).toContainEqual({
      tmbId: 'other-owner',
      permission: OwnerRoleVal
    });
    expect(snapshots[1].collaborators).not.toContainEqual({ tmbId, permission: OwnerRoleVal });
    expect(mockFindByResourceIds).toHaveBeenCalledTimes(1);
  });

  it('2100 个不同父级分三片读取，ACL 也分三片写入', async () => {
    const resources = Array.from({ length: 2100 }, (_, index) => ({
      collectionId: `file-${index}`,
      datasetId,
      parentId: `parent-${index}`,
      tmbId
    }));
    await createCollectionPermissionsBatch({ teamId, resources, tx: createMockTx() });
    expect(mockPermissionEnabled).toHaveBeenCalledTimes(1);
    expect(mockFindByResource).not.toHaveBeenCalled();
    expect(mockFindByResourceIds.mock.calls.map(([args]) => args.resourceIds.length)).toEqual([
      1000, 1000, 100
    ]);
    expect(mockWriteResources.mock.calls.map(([args]) => args.resources.length)).toEqual([
      1000, 1000, 100
    ]);
  });

  it('混合知识库按开关分别处理，关闭态不写 ACL', async () => {
    mockPermissionEnabled.mockImplementation(async ({ datasetId }) => datasetId === 'enabled');
    const tx = createMockTx();
    await createCollectionPermissionsBatch({
      teamId,
      resources: [
        { collectionId: 'first', datasetId: 'enabled', parentId: null, tmbId },
        { collectionId: 'second', datasetId: 'disabled', parentId: null, tmbId }
      ],
      tx
    });
    expect(mockPermissionEnabled).toHaveBeenCalledTimes(2);
    expect(mockFindByResource).toHaveBeenCalledExactlyOnceWith({
      teamId,
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: 'enabled',
      tx
    });
    expect(
      mockWriteResources.mock.calls[0][0].resources.map(
        (item: { resourceId: string }) => item.resourceId
      )
    ).toEqual(['first']);
  });
});
