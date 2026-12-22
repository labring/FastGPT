import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChunkSettingModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import {
  DatasetCollectionTrainingWriteSchema,
  type DatasetCollectionRepository
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  DatasetColCollectionName,
  datasetCollectionMongoCollection
} from '../../../../db/repos/datasetCollection/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [datasetCollectionMongoCollection]
});

describe.each(backends)('DatasetCollectionRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetCollectionRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetCollectionRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('分批恢复文档继承仅影响指定 ID，空页不更新整库', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const tmbId = createEntityId();
    const [first, second] = await repo.createMany({
      items: ['first', 'second'].map((name) => ({
        ...scope,
        tmbId,
        name,
        nameSortKey: name,
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: false
      }))
    });
    await repo.resetInheritPermissionByDataset({ ...scope, ids: [] });
    const read = async (id: string) => (await repo.findById({ id }))?.inheritPermission;
    expect(await read(first._id)).toBe(false);
    await repo.resetInheritPermissionByDataset({ ...scope, ids: [first._id] });
    expect(await read(first._id)).toBe(true);
    expect(await read(second._id)).toBe(false);
  });

  it('includes marked rows only for whole dataset cleanup and reads just the legacy image reference', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const _id = new Types.ObjectId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id,
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        deleteTime: new Date(),
        chunkImagePrefixId: 42,
        metadata: { relatedImgId: 'legacy' }
      }
    });
    const ids = { teamId, collectionIds: [String(_id)] };
    expect(await repo.deleteByIds(ids)).toBe(0);
    expect(await repo.listDatasetDeletionBatch({ teamId, datasetId })).toMatchObject([
      { _id: String(_id), metadata: { relatedImgId: 'legacy' } }
    ]);
    expect(await repo.deleteByIds({ ...ids, includeDeleting: true })).toBe(1);
  });

  it('creates, reads, updates metadata/nameSortKey, enforces externalFileId uniqueness, and strips nameSortKey from DTOs', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const presetId = createEntityId();

    const [created] = await repo.createMany({
      items: [
        {
          _id: presetId,
          teamId: teamId.toUpperCase(),
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Doc A',
          nameSortKey: '0:d:1:doc a',
          externalFileId: 'ext-1',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkSettingMode: ChunkSettingModeEnum.custom,
          autoIndexes: true,
          metadata: { source: 'upload' }
        }
      ]
    });

    expect(created._id).toBe(presetId);
    expect(created.teamId).toBe(teamId);
    expect(created.parentId).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(created, 'nameSortKey')).toBe(false);

    // 同一知识库下重复 externalFileId 触发唯一键冲突映射为 DbUniqueConflictError
    await expect(
      repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc Dup',
            nameSortKey: '0:d:1:doc dup',
            externalFileId: 'ext-1'
          }
        ]
      })
    ).rejects.toThrow(DbUniqueConflictError);

    expect(await repo.findIdByExternalFileId({ datasetId, externalFileId: 'ext-1' })).toBe(
      presetId
    );
    expect(await repo.existsById({ id: presetId })).toBe(true);
    expect(await repo.existsById({ id: 'invalid-id' })).toBe(false);
    expect(await repo.findNameById({ id: presetId })).toBe('Doc A');
    expect(await repo.findDatasetIdById({ teamId, collectionId: presetId })).toBe(datasetId);

    // 局部元数据更新：改名必须同步更新 nameSortKey，不覆盖未提交字段
    await repo.updateMetadataById({
      id: presetId,
      name: 'Alpha Doc',
      nameSortKey: '0:a:1:alpha doc',
      forbid: true
    });
    const reloaded = await repo.findById({ id: presetId, excludeTraining: true });
    expect(reloaded?.name).toBe('Alpha Doc');
    expect(reloaded?.forbid).toBe(true);
    expect(reloaded?.autoIndexes).toBe(true);
    expect(reloaded?.metadata).toEqual({ source: 'upload' });
    expect(Object.prototype.hasOwnProperty.call(reloaded, 'nameSortKey')).toBe(false);

    // 换主原子 CAS：团队或旧负责人不匹配返回 false，匹配时更新并返回 true
    const nextOwnerId = createEntityId();
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId: createEntityId(),
        fromTmbId: tmbId,
        toTmbId: nextOwnerId
      })
    ).toBe(false);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: createEntityId(),
        toTmbId: nextOwnerId
      })
    ).toBe(false);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: tmbId,
        toTmbId: nextOwnerId
      })
    ).toBe(true);
    expect((await repo.findById({ id: presetId, excludeTraining: true }))?.tmbId).toBe(nextOwnerId);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: nextOwnerId,
        toTmbId: tmbId
      })
    ).toBe(true);

    // 通过名称索引排序验证底层确实落库了最新的 nameSortKey（原 0:d:1:doc a 会排在 Beta 之后）
    const [beta] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Beta Doc',
          nameSortKey: '0:b:1:beta doc'
        }
      ]
    });
    const sorted = await repo.listPage({
      filter: { teamId, datasetId, parentScope: { kind: 'root' } },
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    expect(sorted.map((item) => item._id)).toEqual([presetId, beta._id]);

    // chunkImagePrefixId 原子初始化与核验
    const prefix = await repo.ensureChunkImagePrefixId({
      teamId,
      datasetId,
      collectionId: presetId
    });
    expect(prefix).toBe(presetId);
    expect(
      await repo.hasChunkImagePrefixId({
        teamId,
        datasetId,
        collectionId: presetId,
        chunkImagePrefixId: presetId
      })
    ).toBe(true);
  });

  it('supports listPage nameSortKey indexed sort, tag prefilters, tag updates, and audit display fault tolerance', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const tagId = createEntityId();

    const [col1, col2, col3] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Beta',
          nameSortKey: '0:b:1:beta',
          tags: [{ tagId, value: ['v1', 'v2'] }, 'legacy-raw-tag']
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Alpha',
          nameSortKey: '0:a:1:alpha',
          tags: [{ tagId: tagId.toUpperCase(), value: ['v2'] }]
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Folder Z',
          nameSortKey: '0:f:1:folder z'
        }
      ]
    });

    const baseFilter = {
      teamId,
      datasetId,
      parentScope: { kind: 'root' as const }
    };
    const ascPage = await repo.listPage({
      filter: baseFilter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    expect(ascPage.map((row) => row.name)).toEqual(['Alpha', 'Beta', 'Folder Z']);
    expect(ascPage.every((row) => !Object.prototype.hasOwnProperty.call(row, 'nameSortKey'))).toBe(
      true
    );

    // 统计非目录集合数量
    const countMap = await repo.countNonFolderByDatasetIds({
      teamId,
      datasetIds: [datasetId, 'invalid-id']
    });
    expect(countMap.get(datasetId)).toBe(2);
    expect(countMap.get('invalid-id')).toBe(0);

    // 标签预筛（$elemMatch arrayAll 与纯 tagId 前缀索引）与聚合去重
    const prefiltered = await repo.listTagPrefilterCandidates({
      teamId,
      datasetId,
      requiredAllTagIds: [tagId],
      andValueFilters: [{ kind: 'arrayAll', tagId, values: ['v1'] }]
    });
    expect(prefiltered.map((item) => item._id)).toEqual([col1._id]);

    const tagIdOnlyPrefiltered = await repo.listTagPrefilterCandidates({
      teamId,
      datasetId,
      requiredAllTagIds: [tagId]
    });
    expect(tagIdOnlyPrefiltered.map((item) => item._id)).toEqual([col1._id]);

    const usedTags = await repo.aggregateUsedTagValues({ teamId, datasetId });
    expect(usedTags).toHaveLength(2); // lower + upper tagId as stored

    // 大小写 tagId 选项查询与 $pull 删除（保留 legacy string 元素，不误删）
    const matchedByOption = await repo.listByTagOptionValues({
      teamId,
      datasetId,
      tagId,
      optionValues: ['v2']
    });
    expect(matchedByOption.map((item) => item._id).sort()).toEqual([col1._id, col2._id].sort());

    await repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [tagId] });
    const afterPull = await repo.listTagSnapshotsByIds({ teamId, ids: [col1._id, col2._id] });
    const col1Tags = afterPull.find((row) => row._id === col1._id)?.tags;
    const col2Tags = afterPull.find((row) => row._id === col2._id)?.tags;
    expect(col1Tags).toEqual(['legacy-raw-tag']);
    expect(col2Tags).toEqual([]);

    // 审计回表容错：插入包含脏展示字段（非字符串 name、未知 type、非法 datasetId）且无 nameSortKey 的历史文档
    const dirtyColId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyColId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        name: 12345,
        type: 'obsolete_legacy_type',
        tags: 'not-an-array-legacy'
      }
    });

    // pullTagsByTagIds 遇到非数组 tags 脏行绝不报错
    await expect(
      repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [createEntityId()] })
    ).resolves.toBeUndefined();

    // 审计展示必须保留存活记录（绝不因脏展示字段丢弃导致误标 deleted: true），但非法 teamId 必须抛错
    const auditRows = await repo.listAuditDisplaysByIds({
      teamId,
      ids: [col1._id, dirtyColId],
      useReadReplica: true
    });
    expect(auditRows).toEqual(
      expect.arrayContaining([
        { _id: col1._id, name: 'Beta', type: DatasetCollectionTypeEnum.file, datasetId },
        { _id: dirtyColId, name: undefined, type: undefined, datasetId }
      ])
    );
    await expect(
      repo.listAuditDisplaysByIds({ teamId: 'not-an-oid', ids: [col1._id] })
    ).rejects.toThrow();

    // 插入中文已回填记录，验证 listPage 直接按 nameSortKey 索引排序（拼音分组 0 排在 ASCII 字母 1 之前）
    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: '安全文档',
          nameSortKey: '0:a:0:an quan wen dang'
        }
      ]
    });
    const indexedSortPage = await repo.listPage({
      filter: baseFilter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    // 按 nameSortKey 升序排列；dirtyColId 缺 nameSortKey 且含非法字段，在读边界被安全跳过
    expect(indexedSortPage.map((row) => row.name)).toEqual([
      '安全文档',
      'Alpha',
      'Beta',
      'Folder Z'
    ]);
    expect(col3._id).toBeDefined();
  });

  it('reports skippedCount on listPermissionItems, preserves legacy nullable tags on list/detail, and isolates/fails-fast sync delete snapshots', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const tagId = createEntityId();
    const folderId = createEntityId();
    const childId = createEntityId();
    const badPermId = createEntityId();

    await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Parent Dir',
          nameSortKey: '0:p:1:parent dir',
          apiFileId: 'dir-1'
        }
      ]
    });

    // 1. 插入含历史空标签值 { tagId, value: null }、null 元素与损坏 training 字段的子节点
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(childId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Child With Legacy Tags',
        nameSortKey: '0:c:1:child with legacy tags',
        apiFileId: 'file-1',
        tags: [
          { tagId: new Types.ObjectId(tagId), value: 'valid-val' },
          { tagId, value: null },
          null,
          'legacy-string-tag'
        ],
        training: {
          status: 'corrupted_legacy_status',
          usageId: new Types.ObjectId(),
          revision: 1
        },
        createTime: new Date(),
        updateTime: new Date()
      }
    });

    // 列表、详情与 listByDataset 仅跳过损坏的标签元素，保留集合记录本身及同记录中的合法标签
    const listFilter = {
      teamId,
      datasetId,
      parentScope: { kind: 'parent' as const, parentId: folderId }
    };
    expect(await repo.countByListFilter({ filter: listFilter })).toBe(1);
    const listedPage = await repo.listPage({
      filter: listFilter,
      sortBy: 'updateTime',
      sortOrder: 'desc',
      offset: 0,
      limit: 10
    });
    expect(listedPage).toHaveLength(1);
    expect(listedPage[0]).toMatchObject({
      _id: childId,
      tags: [{ tagId, value: 'valid-val' }, 'legacy-string-tag']
    });

    const detailDoc = await repo.findById({ id: childId, excludeTraining: true });
    expect(detailDoc).toMatchObject({
      _id: childId,
      tags: [{ tagId, value: 'valid-val' }, 'legacy-string-tag']
    });

    // 移除损坏 training 字段后 listByDataset 亦能完整保留含历史空标签值的集合
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badPermId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        type: DatasetCollectionTypeEnum.file,
        name: 'Clean Training Legacy Tags',
        nameSortKey: '0:c:1:clean training legacy tags',
        tags: [{ tagId, value: null }, null, { tagId, value: 'kept' }],
        createTime: new Date(),
        updateTime: new Date()
      }
    });
    const byDataset = await repo.listByDataset({ teamId, datasetId });
    expect(byDataset.map((item) => item._id).sort()).toEqual([folderId, badPermId].sort());
    expect(byDataset.find((item) => item._id === badPermId)?.tags).toEqual([
      { tagId, value: 'kept' }
    ]);

    // 2. listSyncPlanSnapshotsByDataset 与 listSyncDeleteSnapshotsByDataset 隔离 tags/training 脏字段，保留父目录与子节点完整关系
    const planSnapshots = await repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId });
    expect(planSnapshots.map((item) => item._id).sort()).toEqual(
      [folderId, childId, badPermId].sort()
    );
    const syncSnapshots = await repo.listSyncDeleteSnapshotsByDataset({ teamId, datasetId });
    expect(syncSnapshots.map((item) => item._id).sort()).toEqual(
      [folderId, childId, badPermId].sort()
    );

    // 3. listPermissionItems 完整读出时 skippedCount === 0；写入无法解析行时准确上报 skippedCount > 0
    const cleanPermRes = await repo.listPermissionItems({
      teamId,
      datasetId,
      excludeFolder: true
    });
    expect(cleanPermRes.skippedCount).toBe(0);
    expect(cleanPermRes.items.map((item) => item._id).sort()).toEqual([childId, badPermId].sort());

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: 'corrupted-tmb-id',
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        type: 'corrupted_invalid_type',
        name: 'Corrupted Row'
      }
    });
    const partialPermRes = await repo.listPermissionItems({
      teamId,
      datasetId,
      excludeFolder: true
    });
    expect(partialPermRes.skippedCount).toBe(1);
    expect(partialPermRes.items.map((item) => item._id).sort()).toEqual(
      [childId, badPermId].sort()
    );

    // 4. listSyncPlanSnapshotsByDataset 与 listSyncDeleteSnapshotsByDataset 遇到核心规划/树/清理字段损坏时必须 Fail-Fast 抛 DbRecordCorruptedError
    await expect(repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId })).rejects.toThrow(
      DbRecordCorruptedError
    );
    await expect(repo.listSyncDeleteSnapshotsByDataset({ teamId, datasetId })).rejects.toThrow(
      DbRecordCorruptedError
    );
  });

  it('returns complete sync plan snapshots across dirty training fields and fails fast on corrupted planning fields', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const folderId = createEntityId();
    const localChildId = createEntityId();
    const badStatusFileId = createEntityId();
    const badUsageFileId = createEntityId();

    await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Plan Root',
          nameSortKey: '0:p:1:plan root',
          apiFileId: 'dir-plan',
          inheritPermission: true,
          syncChildren: false
        },
        {
          // 非 API 集合也必须被规划快照读出，供父级去环与旧树关系校验消费
          _id: localChildId,
          teamId,
          tmbId,
          datasetId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Manual Child',
          nameSortKey: '0:m:1:manual child'
        }
      ]
    });

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badStatusFileId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Dirty Status API File',
        nameSortKey: '0:d:1:dirty status api file',
        apiFileId: 'file-bad-status',
        apiFileParentId: 'dir-plan',
        training: {
          status: 'corrupted_legacy_status',
          usageId: new Types.ObjectId(),
          revision: 1
        },
        tags: [{ tagId: 'bad-tag', value: null }]
      }
    });

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badUsageFileId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Dirty Usage API File',
        nameSortKey: '0:d:1:dirty usage api file',
        apiFileId: 'file-bad-usage',
        apiFileParentId: 'dir-plan',
        inheritPermission: false,
        syncChildren: true,
        metadata: { apiFileSourceId: 'file-bad-usage' },
        training: {
          status: 'active',
          usageId: 'corrupted-usage-id',
          revision: 1
        }
      }
    });

    // listByDataset 会跳过含非法 training.status / training.usageId 的既有 apiFile 记录
    const fullList = await repo.listByDataset({ teamId, datasetId });
    expect(fullList.map((item) => item._id).sort()).toEqual([folderId, localChildId].sort());

    // listSyncPlanSnapshotsByDataset 隔离无关脏字段，完整保留既有 apiFile 与非 API 节点
    const snapshots = await repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId });
    expect(snapshots).toHaveLength(4);
    expect(snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: folderId,
          parentId: null,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Plan Root',
          apiFileId: 'dir-plan',
          inheritPermission: true,
          syncChildren: false
        }),
        expect.objectContaining({
          _id: localChildId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Manual Child'
        }),
        expect.objectContaining({
          _id: badStatusFileId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.apiFile,
          name: 'Dirty Status API File',
          apiFileId: 'file-bad-status',
          apiFileParentId: 'dir-plan'
        }),
        expect.objectContaining({
          _id: badUsageFileId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.apiFile,
          name: 'Dirty Usage API File',
          apiFileId: 'file-bad-usage',
          apiFileParentId: 'dir-plan',
          inheritPermission: false,
          syncChildren: true,
          metadata: { apiFileSourceId: 'file-bad-usage' }
        })
      ])
    );

    // 规划所需字段（如 type 或 name）损坏时必须 Fail-Fast 抛 DbRecordCorruptedError 而非静默丢行
    const corruptedTypeDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(corruptedTypeDatasetId),
        parentId: null,
        type: 'corrupted_invalid_type',
        name: 'Bad Type'
      }
    });
    await expect(
      repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId: corruptedTypeDatasetId })
    ).rejects.toThrow(DbRecordCorruptedError);

    const corruptedNameDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(corruptedNameDatasetId),
        parentId: null,
        type: DatasetCollectionTypeEnum.apiFile,
        name: null,
        apiFileId: 'file-bad-name'
      }
    });
    await expect(
      repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId: corruptedNameDatasetId })
    ).rejects.toThrow(DbRecordCorruptedError);
  });

  it('supports training lifecycle state machine, runningItems Map normalization, pause/resume CAS, and archive cursor streaming', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const usageId = createEntityId();
    const folderId = createEntityId();
    const runId = 'run-1';
    const itemId = createEntityId();

    const [folder, doc] = await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Archive Folder',
          nameSortKey: '0:a:1:archive folder'
        },
        {
          teamId,
          tmbId,
          datasetId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Training Doc',
          nameSortKey: '0:t:1:training doc',
          fileId: 'dataset/file-1.pdf',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active' },
            runningItems: { [itemId]: TrainingModeEnum.index }
          }
        }
      ]
    });

    // createMany 返回的 runningItems 必须已从 Mongoose Map 归一为普通对象
    expect(doc.training?.runningItems).toEqual({ [itemId]: TrainingModeEnum.index });
    expect(folder._id).toBe(folderId);

    // 领取执行权会清空 runningItems 并递增 revision
    const claimed = await repo.claimTrainingRun({ collectionId: doc._id, runId });
    expect(claimed?.training?.runId).toBe(runId);
    expect(claimed?.training?.runningItems).toBeUndefined();
    expect(claimed?.training?.revision).toBe(2);

    expect(await repo.findActiveTrainingParseState({ collectionId: doc._id, runId })).toEqual({
      active: true
    });
    expect(
      await repo.findActiveTrainingParseState({ collectionId: doc._id, runId: 'wrong' })
    ).toBeNull();
    expect(
      await repo.markTrainingItemRunning({
        collectionId: doc._id,
        runId,
        itemId,
        stage: TrainingModeEnum.parse
      })
    ).toBe(true);
    expect(
      await repo.existsOwnedTrainingRun({
        collectionId: doc._id,
        runId,
        teamId,
        datasetId,
        usageId
      })
    ).toBe(true);

    const statusWithRunning = await repo.findTrainingStatusById({
      id: doc._id,
      teamId,
      datasetId,
      includeRunning: true
    });
    expect(statusWithRunning?.training?.runningItems).toEqual({ [itemId]: TrainingModeEnum.parse });

    // 暂停 -> 恢复 CAS（带精确 pausedAt 校验）
    const pausedAt = new Date('2026-12-01T12:00:00.000Z');
    expect(
      await repo.pauseOwnedTrainingRun({
        teamId,
        collectionId: doc._id,
        runId,
        status: 'paused_unpaid',
        pausedAt
      })
    ).toBe(datasetId);
    expect(
      await repo.pauseOwnedTrainingRun({
        teamId,
        collectionId: doc._id,
        runId,
        status: 'paused_unpaid',
        pausedAt
      })
    ).toBeNull();

    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual(['paused_unpaid']);

    // 单复数作用域交集：命中返回结果，互斥或越界必须返回空
    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [doc._id, folder._id],
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual(['paused_unpaid']);
    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [folder._id],
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual([]);

    const pausedItems: Array<{ _id: string; pausedAt?: Date }> = [];
    for await (const item of repo.iteratePausedTrainingForResume({
      teamId,
      datasetId,
      collectionId: doc._id,
      collectionIds: [doc._id, folder._id],
      statuses: ['paused_unpaid']
    })) {
      pausedItems.push({ _id: item._id, pausedAt: item.training?.pausedAt });
    }
    expect(pausedItems).toEqual([{ _id: doc._id, pausedAt }]);

    const disjointPausedItems: string[] = [];
    for await (const item of repo.iteratePausedTrainingForResume({
      teamId,
      datasetId,
      collectionId: doc._id,
      collectionIds: [folder._id],
      statuses: ['paused_unpaid']
    })) {
      disjointPausedItems.push(item._id);
    }
    expect(disjointPausedItems).toEqual([]);

    // 越界或交集为空的作用域必须拒绝恢复且不得修改目标文档状态
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: folder._id,
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionIds: [folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();

    // 错误 pausedAt 的 CAS 必须拒绝
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: new Date('2026-12-01T12:05:00.000Z')
      })
    ).toBeNull();

    // 命中作用域交集且 pausedAt 匹配时必须成功恢复并返回 parseActive
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [doc._id, folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toEqual({ parseActive: true });

    // listPermissionSyncTargets 同时传 ids 与 parentIds 时必须同时生效（求交集）
    expect(
      (
        await repo.listPermissionSyncTargets({
          teamId,
          datasetId,
          ids: [doc._id, folder._id],
          parentIds: [folderId]
        })
      ).map((item) => item._id)
    ).toEqual([doc._id]);

    // listOwnedIdAndDatasetPage 基于 raw keyset 分页返回稳定 nextCursor
    const ownedPage1 = await repo.listOwnedIdAndDatasetPage({
      teamId,
      tmbId,
      limit: 1
    });
    expect(ownedPage1.items).toHaveLength(1);
    expect(ownedPage1.nextCursor).toBe(ownedPage1.items[0]._id);
    const ownedPage2 = await repo.listOwnedIdAndDatasetPage({
      teamId,
      tmbId,
      afterId: ownedPage1.nextCursor,
      limit: 1
    });
    expect(ownedPage2.items).toHaveLength(1);
    expect(ownedPage2.nextCursor).toBeUndefined();
    expect([...ownedPage1.items, ...ownedPage2.items].map((item) => item._id).sort()).toEqual(
      [doc._id, folder._id].sort()
    );

    // 归档流式游标读取
    const streamed: string[] = [];
    for await (const item of repo.iterateArchiveItemsByParentIds({
      teamId,
      datasetId,
      parentIds: [folderId],
      batchSize: 2
    })) {
      streamed.push(item._id);
    }
    expect(streamed).toEqual([doc._id]);
  });

  it('marks only active pages of one team and dataset, including legacy pages', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const page = {
      teamId: new Types.ObjectId(scope.teamId),
      datasetId: new Types.ObjectId(scope.datasetId)
    };
    for (const fields of [
      {},
      { deleteTime: new Date() },
      { teamId: new Types.ObjectId() },
      { datasetId: new Types.ObjectId() }
    ]) {
      await ctx.insertRawRow({ table: DatasetColCollectionName, row: { ...page, ...fields } });
    }
    await expect(
      repo.markForDeletion({ ...scope, datasetId: 'invalid', collectionIds: [] })
    ).rejects.toMatchObject({ name: 'BSONError' });
    await expect(
      repo.iterateActiveDeletionBatches({ ...scope, teamId: 'invalid' }).next()
    ).rejects.toMatchObject({ name: 'BSONError' });
    expect(await repo.markForDeletion({ ...scope, collectionIds: ['invalid'] })).toBe(0);
    const [pages] = await Array.fromAsync(repo.iterateActiveDeletionBatches(scope));
    expect(pages).toHaveLength(1);
    const collectionIds = pages.map((row) => row._id);
    expect(await repo.markForDeletion({ ...scope, collectionIds })).toBe(1);
    expect(await repo.markForDeletion({ ...scope, collectionIds })).toBe(0);
    expect(await Array.fromAsync(repo.iterateActiveDeletionBatches(scope))).toEqual([]);
    expect(await repo.listDeletingIds(scope)).toHaveLength(2);
  });

  it('handles chunked $in reads/deletes beyond MAX_MONGO_INSERT_CHUNK_SIZE and bulkUpdateParents partial failures', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const total = MAX_MONGO_INSERT_CHUNK_SIZE + 5;

    const items = Array.from({ length: total }, (_, idx) => ({
      teamId,
      tmbId,
      datasetId,
      type: DatasetCollectionTypeEnum.file,
      name: `Batch-${idx}`,
      nameSortKey: `0:b:1:batch-${idx}`
    }));

    const created = await repo.createMany({ items });
    expect(created).toHaveLength(total);

    const allIds = created.map((item) => item._id);
    const foundExisting = await repo.findExistingIds({ teamId, ids: allIds });
    expect(foundExisting).toHaveLength(total);

    // bulkUpdateParents 对非法 ID 单独标失败而不中断合法更新
    const folderId = createEntityId();
    const updateRes = await repo.bulkUpdateParents({
      teamId,
      updates: [
        { id: allIds[0], parentId: folderId, apiFileParentId: 'remote-parent-1' },
        { id: 'invalid-id', parentId: null, apiFileParentId: null },
        { id: allIds[1], parentId: null, apiFileParentId: null }
      ]
    });
    expect(updateRes.successIds).toEqual([allIds[0], allIds[1]]);
    expect(updateRes.failedIds).toEqual(['invalid-id']);
    expect(updateRes.matchedCount).toBe(2);

    const deletedCount = await repo.deleteByIds({ teamId, collectionIds: allIds });
    expect(deletedCount).toBe(total);
  });

  it.each(['future_unknown_mode', null])(
    'keeps pending retraining readable and cancellable with stored split mode %s',
    async (chunkSplitMode) => {
      const _id = new Types.ObjectId();
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const collectionId = String(_id);
      const retrainSettings = { chunkSplitMode, chunkSize: 500, autoIndexes: false };
      await ctx.insertRawRow({
        table: DatasetColCollectionName,
        row: {
          _id,
          teamId: new Types.ObjectId(teamId),
          datasetId: new Types.ObjectId(datasetId),
          tmbId: new Types.ObjectId(),
          name: 'Pending retrain',
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'active',
            usageId: new Types.ObjectId(),
            revision: 1,
            parse: { status: 'active', clearBeforePromote: true, retrainSettings }
          }
        }
      });

      const lookup = { teamId, datasetId, id: collectionId };
      const doc = await repo.findById(lookup);
      expect(doc?.training?.parse?.retrainSettings).toEqual(retrainSettings);
      expect(DatasetCollectionTrainingWriteSchema.safeParse(doc?.training).success).toBe(false);
      const admission = await repo.findTrainingAdmissionById(lookup);
      expect(admission?.training?.parse).toEqual({ status: 'active', clearBeforePromote: true });
      const run = await repo.claimTrainingRun({ collectionId, runId: 'retrain-run' });
      expect(run?.training).toMatchObject({ runId: 'retrain-run', parse: { retrainSettings } });
      expect(
        await repo.cancelTrainingTask({ teamId, datasetId, collectionId, cancelParse: true })
      ).toBe(true);
      expect((await repo.findById(lookup))?.training?.parse).toBeUndefined();
    }
  );

  it('enforces parse staging commit pointer (parseRunId) invariants across state transitions, cancel, and team quota pause', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const usageId = createEntityId();

    const retrainSettings = {
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      autoIndexes: false,
      customPdfParse: false
    };
    const [promotingDoc, plainParseDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Promoting Doc',
          nameSortKey: '0:p:1:promoting doc',
          trainingType: DatasetCollectionDataProcessModeEnum.qa,
          qaPrompt: 'old QA prompt',
          customPdfParse: true,
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active', retrainSettings }
          }
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Plain Parse Doc',
          nameSortKey: '0:p:1:plain parse doc',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active' }
          }
        }
      ]
    });

    const runId = 'run-promote-1';
    const parseRunId = 'parse-run-1';
    expect(await repo.claimTrainingRun({ collectionId: promotingDoc._id, runId })).not.toBeNull();

    // 在途暂存阶段（尚未提交 parseRunId）：当前活跃 trainingRunId 必须受孤儿巡检保护，失权/错误 runId 不受保护
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: runId
      })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: 'stale-run-id'
      })
    ).toBe(false);

    expect(await repo.findById({ id: promotingDoc._id, teamId })).toMatchObject({
      trainingType: DatasetCollectionDataProcessModeEnum.qa,
      qaPrompt: 'old QA prompt',
      customPdfParse: true,
      training: { parse: { retrainSettings } }
    });
    // 提交暂存指针、预期总数并回写文档元信息；非法 stagedCount 或重复提交必须拒绝
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        stagedCount: 0
      })
    ).toBe(false);
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        stagedCount: 1200,
        retrainSettings,
        update: {
          name: 'Renamed After Parse',
          nameSortKey: '0:r:1:renamed after parse',
          rawTextLength: 1024,
          hashRawText: 'hash-1'
        }
      })
    ).toBe(true);
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId: 'parse-run-2',
        stagedCount: 1200
      })
    ).toBe(false);
    expect(
      await repo.isTrainingParseRunProtected({ collectionId: promotingDoc._id, parseRunId })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId: 'parse-run-other'
      })
    ).toBe(false);

    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: true,
      parseRunId,
      stagedCount: 1200,
      nextPromoteSeq: 0,
      pendingHashRawText: 'hash-1'
    });
    // 提交暂存阶段不提前覆写顶层 hashRawText，仅寄存于 training.parse.pendingHashRawText
    const committedBeforePromote = await repo.findById({ id: promotingDoc._id, teamId });
    expect(committedBeforePromote).toMatchObject(retrainSettings);
    expect(committedBeforePromote?.qaPrompt).toBeUndefined();
    expect(committedBeforePromote?.training?.parse?.retrainSettings).toBeUndefined();
    expect(committedBeforePromote?.hashRawText).toBeUndefined();
    expect(committedBeforePromote?.training?.parse?.pendingHashRawText).toBe('hash-1');

    // 推进已转正连续序号：匹配 expectedNextSeq 成功，失配或倒退拒绝
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        expectedNextSeq: 500,
        nextSeq: 1000
      })
    ).toBe(false);
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        expectedNextSeq: 0,
        nextSeq: 500
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: true,
      parseRunId,
      stagedCount: 1200,
      nextPromoteSeq: 500,
      pendingHashRawText: 'hash-1'
    });

    const updatedDoc = await repo.findById({ id: promotingDoc._id, teamId });
    expect(updatedDoc).toMatchObject({
      name: 'Renamed After Parse',
      rawTextLength: 1024,
      parseIncomplete: true,
      training: {
        parse: {
          status: 'active',
          parseRunId,
          stagedCount: 1200,
          nextPromoteSeq: 500,
          pendingHashRawText: 'hash-1'
        }
      }
    });
    expect(updatedDoc?.hashRawText).toBeUndefined();

    // 已提交搬运转正的文档：禁止 failTrainingParse、禁止 cancelTrainingTask(cancelParse=true)、禁止团队配额暂停误停
    expect(
      await repo.failTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        errorMsg: 'should not overwrite'
      })
    ).toBe(false);
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: promotingDoc._id,
        cancelParse: true
      })
    ).toBe(false);

    const pausedAt = new Date('2026-12-16T00:00:00.000Z');
    expect(await repo.listActiveTeamTrainingPage({ teamId, limit: 10 })).toEqual({
      items: [{ collectionId: plainParseDoc._id, datasetId, parseActive: true }]
    });
    expect(
      await repo.pauseTeamTrainingCollections({
        teamId,
        collectionIds: [plainParseDoc._id, promotingDoc._id],
        status: 'paused_capacity',
        pausedAt
      })
    ).toBe(1);
    expect(await repo.listActiveTeamTrainingPage({ teamId, limit: 10 })).toEqual({ items: [] });
    // 已提交暂存批次的转正集合不进入默认/待解析暂停页，仅在 includeParsing 撤销页可见。
    expect(
      await repo.listActiveTeamTrainingPage({ teamId, limit: 10, includeParsing: true })
    ).toEqual({
      items: [{ collectionId: promotingDoc._id, datasetId, parseActive: false }]
    });

    // 未提交 parseRunId 的 plainParseDoc 已被暂停且可随时取消
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: plainParseDoc._id,
        cancelParse: true
      })
    ).toBe(true);

    // completeTrainingParse 校验 expectedParseRunId：不匹配拒绝，匹配则关闭 parse、发布 hashRawText 并清除 parseIncomplete
    expect(
      await repo.completeTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        expectedParseRunId: 'wrong-parse-run'
      })
    ).toBe(false);
    expect(
      await repo.completeTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        expectedParseRunId: parseRunId,
        update: { hashRawText: 'hash-1' }
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: false
    });
    const completedPromotingDoc = await repo.findById({ id: promotingDoc._id, teamId });
    expect(completedPromotingDoc?.hashRawText).toBe('hash-1');
    expect(completedPromotingDoc?.parseIncomplete).toBeUndefined();
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: runId
      })
    ).toBe(false);

    // 已提交批次的确定性完整性失败终态契约：
    // 仅显式传入匹配 expectedParseRunId 才允许落到 error 并保留 parseRunId；落错后不再受孤儿保护、禁止 retry 重解析、允许 cancel 与重新激活同步
    const [failedCommittedDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.link,
          name: 'Committed Integrity Failure Doc',
          nameSortKey: 'committed integrity failure doc',
          rawLink: 'https://example.com/corrupt',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active', clearBeforePromote: true }
          }
        }
      ]
    });
    const corruptRunId = 'run-corrupt-1';
    const corruptParseRunId = 'parse-run-corrupt-1';
    expect(
      await repo.claimTrainingRun({ collectionId: failedCommittedDoc._id, runId: corruptRunId })
    ).toBeTruthy();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        parseRunId: corruptParseRunId,
        stagedCount: 5
      })
    ).toBe(true);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        expectedParseRunId: 'wrong-parse-run',
        errorMsg: 'wrong run'
      })
    ).toBe(false);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        expectedParseRunId: corruptParseRunId,
        errorMsg: 'Staged parse chunk sequence gap'
      })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: failedCommittedDoc._id,
        parseRunId: corruptParseRunId,
        trainingRunId: corruptRunId
      })
    ).toBe(false);
    // retryTrainingParse 不得激活带 parseRunId 的失败态
    await repo.retryTrainingParse({ teamId, datasetId, collectionId: failedCommittedDoc._id });
    expect(
      (await repo.findById({ id: failedCommittedDoc._id, teamId }))?.training?.parse
    ).toMatchObject({
      status: 'error',
      parseRunId: corruptParseRunId,
      errorMsg: 'Staged parse chunk sequence gap'
    });
    // 允许 bumpOrInitializeTraining(activateParse=true) 覆盖失败态重新同步
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: failedCommittedDoc._id,
        mode: {
          kind: 'bump',
          resume: true,
          activateParse: true,
          parsePayload: { clearBeforePromote: true }
        }
      })
    ).toBe(true);
    // 再次模拟落错后，cancelTrainingTask(cancelParse=true) 允许清除失败态
    const corruptRunId2 = 'run-corrupt-2';
    expect(
      await repo.claimTrainingRun({ collectionId: failedCommittedDoc._id, runId: corruptRunId2 })
    ).toBeTruthy();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId2,
        parseRunId: 'parse-run-corrupt-2',
        stagedCount: 2
      })
    ).toBe(true);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId2,
        expectedParseRunId: 'parse-run-corrupt-2',
        errorMsg: 'Committed staged parse chunks missing'
      })
    ).toBe(true);
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: failedCommittedDoc._id,
        cancelParse: true
      })
    ).toBe(true);
    expect(
      (await repo.findById({ id: failedCommittedDoc._id, teamId }))?.training?.parse
    ).toBeUndefined();

    // 普通无 training 集合与普通新建解析（无 clearBeforePromote）允许并发写分块
    const [syncDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.link,
          name: 'In-Place Sync Page',
          nameSortKey: '0:i:1:in-place sync page'
        }
      ]
    });
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'initialize',
          usageId,
          activateParse: true,
          parsePayload: { rawTextS3Key: `dataset/${datasetId}/initial-raw.txt` }
        }
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);

    // bumpOrInitializeTraining 支持 parsePayload（rawTextS3Key / pendingName / clearBeforePromote），
    // 一旦设置 clearBeforePromote=true，整个待清空窗口（排队/暂存/失败待重试/清旧）都拒绝非解析写分块，直到取消或清旧完成
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);
    expect(await repo.listParseRawTextKeysByIds({ teamId, collectionIds: [syncDoc._id] })).toEqual([
      {
        _id: syncDoc._id,
        datasetId,
        training: {
          parse: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`
          }
        }
      }
    ]);
    // 排队/未提交 parseRunId 时已拦截普通追加与 lockForChunkWrite，但允许新同步覆盖未提交解析
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);

    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).not.toBeNull();
    expect(
      await repo.findActiveTrainingParseState({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).toEqual({
      active: true,
      rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
      pendingName: 'Renamed Sync Page',
      clearBeforePromote: true
    });

    // failTrainingParse 必须保留 rawTextS3Key / pendingName / clearBeforePromote 供重试与清理，且继续拦截并发写分块
    expect(
      await repo.failTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        errorMsg: 'temp quota error'
      })
    ).toBe(true);
    const failedSyncDoc = await repo.findById({ id: syncDoc._id, teamId });
    expect(failedSyncDoc?.training?.parse).toEqual({
      status: 'error',
      errorMsg: 'temp quota error',
      rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
      pendingName: 'Renamed Sync Page',
      clearBeforePromote: true
    });
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);

    // 取消未提交的待清空解析后立即解锁写入，随后再次挂载可进入正常重试与清旧
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        cancelParse: true
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);
    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).not.toBeNull();
    expect(
      await repo.failTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        errorMsg: 'temp quota error'
      })
    ).toBe(true);

    // 重试恢复并提交 parseRunId 进入 clearing：unset rawTextS3Key/pendingName，拦截并发追加与推进
    await repo.retryTrainingParse({ teamId, datasetId, collectionId: syncDoc._id });
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run',
        stagedCount: 5,
        update: {
          name: 'Renamed Sync Page',
          nameSortKey: '0:r:1:renamed sync page',
          hashRawText: 'hash-v2'
        }
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).toEqual({
      active: true,
      parseRunId: 'sync-parse-run',
      stagedCount: 5,
      nextPromoteSeq: 0,
      pendingHashRawText: 'hash-v2',
      clearBeforePromote: true
    });
    // clearing 期间：bump(pushData)、bump(activateParse)、lockForChunkWrite、advancePromotion、completeParse 全部被原子拒绝
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump', activateParse: true, parsePayload: { clearBeforePromote: true } }
      })
    ).toBe(false);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run',
        expectedNextSeq: 0,
        nextSeq: 5
      })
    ).toBe(false);
    expect(
      await repo.completeTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        expectedParseRunId: 'sync-parse-run'
      })
    ).toBe(false);

    // 清旧完成后解锁转正与并发写分块
    expect(
      await repo.finishTrainingParseClearing({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run'
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);
    expect(
      await repo.completeTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        expectedParseRunId: 'sync-parse-run'
      })
    ).toBe(true);

    // 空分块原地同步（stagedCount=0 + clearBeforePromote=true）由 finishTrainingParseClearing(completeParse=true) 直接收尾
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: { clearBeforePromote: true }
        }
      })
    ).toBe(true);
    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-empty' })
    ).not.toBeNull();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty',
        parseRunId: 'sync-empty-run',
        stagedCount: 0
      })
    ).toBe(true);
    expect(
      await repo.finishTrainingParseClearing({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty',
        parseRunId: 'sync-empty-run',
        completeParse: true
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty'
      })
    ).toEqual({ active: false });
  });

  it('pages active training by dataset scope and revokes bounded active collections without touching other scopes', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const datasetA = createEntityId();
    const datasetB = createEntityId();
    const usageId = createEntityId();

    const [promoting, running, activeNoRunId, paused, otherTeam] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: datasetA,
          type: DatasetCollectionTypeEnum.file,
          name: 'promoting',
          nameSortKey: '0:p:1:promoting',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            runId: 'promote-run',
            parse: { status: 'active', parseRunId: 'parse-run-1' }
          }
        },
        {
          teamId,
          tmbId,
          datasetId: datasetA,
          type: DatasetCollectionTypeEnum.file,
          name: 'running',
          nameSortKey: '0:r:1:running',
          training: {
            status: 'active',
            usageId,
            revision: 3,
            runId: 'active-run',
            runningItems: { [createEntityId()]: TrainingModeEnum.index }
          }
        },
        {
          teamId,
          tmbId,
          datasetId: datasetA,
          type: DatasetCollectionTypeEnum.file,
          name: 'active-no-run-id',
          nameSortKey: '0:a:1:active-no-run-id',
          training: { status: 'active', usageId, revision: 1 }
        },
        {
          teamId,
          tmbId,
          datasetId: datasetA,
          type: DatasetCollectionTypeEnum.file,
          name: 'paused',
          nameSortKey: '0:p:1:paused',
          training: {
            status: 'paused_unpaid',
            pausedAt: new Date('2026-12-22T00:00:00.000Z'),
            usageId,
            revision: 1,
            runId: 'paused-run'
          }
        },
        {
          teamId: otherTeamId,
          tmbId,
          datasetId: datasetA,
          type: DatasetCollectionTypeEnum.file,
          name: 'other team',
          nameSortKey: '0:o:1:other team',
          training: { status: 'active', usageId, revision: 1, runId: 'other-run' }
        }
      ]
    });
    const [datasetBCollection] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId: datasetB,
          type: DatasetCollectionTypeEnum.file,
          name: 'dataset-b-active',
          nameSortKey: '0:d:1:dataset-b-active',
          training: { status: 'active', usageId, revision: 1, runId: 'ds-b-run' }
        }
      ]
    });
    const deletedId = createEntityId();
    // 已软删集合即便仍残留 active 训练字段也不得进入活跃页或被撤销。
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(deletedId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetA),
        type: DatasetCollectionTypeEnum.file,
        name: 'deleted',
        deleteTime: new Date(),
        training: { status: 'active', usageId, revision: 1, runId: 'deleted-run' }
      }
    });

    const pendingPage = await repo.listActiveTeamTrainingPage({
      teamId,
      limit: 10
    });
    expect(pendingPage.items.map(({ collectionId }) => collectionId).sort()).toEqual(
      [running._id, activeNoRunId._id, datasetBCollection._id].sort()
    );
    expect(pendingPage.items.every((item) => item.parseActive === false)).toBe(true);

    const allDatasetAPage = await repo.listActiveTeamTrainingPage({
      teamId,
      datasetIds: [datasetA],
      includeParsing: true,
      limit: 10
    });
    expect(allDatasetAPage.items).toEqual(
      [
        { collectionId: promoting._id, datasetId: datasetA, parseActive: false },
        { collectionId: running._id, datasetId: datasetA, parseActive: false },
        { collectionId: activeNoRunId._id, datasetId: datasetA, parseActive: false }
      ].sort((a, b) => a.collectionId.localeCompare(b.collectionId))
    );
    expect(await repo.listActiveTeamTrainingPage({ teamId, datasetIds: [], limit: 10 })).toEqual({
      items: []
    });
    await expect(
      repo.listActiveTeamTrainingPage({
        teamId,
        datasetIds: Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE + 1 }, () => createEntityId()),
        limit: 10
      })
    ).rejects.toBeInstanceOf(RangeError);

    expect(
      await repo.revokeActiveTrainingCollections({
        teamId,
        collectionIds: [
          promoting._id,
          running._id,
          activeNoRunId._id,
          deletedId,
          paused._id,
          otherTeam._id,
          'invalid-id'
        ]
      })
    ).toBe(2);
    expect(
      await repo.revokeActiveTrainingCollections({
        teamId,
        collectionIds: [datasetBCollection._id]
      })
    ).toBe(1);
    // 重放撤销：已无 runId/runningItems 的集合不再递增 revision，保持幂等。
    expect(
      await repo.revokeActiveTrainingCollections({
        teamId,
        collectionIds: [promoting._id, running._id]
      })
    ).toBe(0);
    expect(await repo.revokeActiveTrainingCollections({ teamId, collectionIds: [] })).toBe(0);
    await expect(
      repo.revokeActiveTrainingCollections({
        teamId,
        collectionIds: Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE + 1 }, () =>
          createEntityId()
        )
      })
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      repo.pauseTeamTrainingCollections({
        teamId,
        collectionIds: Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE + 1 }, () =>
          createEntityId()
        ),
        status: 'paused_unpaid',
        pausedAt: new Date('2026-12-22T00:00:00.000Z')
      })
    ).rejects.toBeInstanceOf(RangeError);

    const raw = (id: string) =>
      repo.findById({ id, teamId: id === otherTeam._id ? otherTeamId : teamId });
    const [
      promotingAfter,
      runningAfter,
      activeNoRunIdAfter,
      deletedAfter,
      pausedAfter,
      otherAfter,
      datasetBAfter
    ] = await Promise.all([
      raw(promoting._id),
      raw(running._id),
      raw(activeNoRunId._id),
      raw(deletedId),
      raw(paused._id),
      raw(otherTeam._id),
      repo.findById({ id: datasetBCollection._id, teamId })
    ]);
    expect(promotingAfter?.training).toMatchObject({
      status: 'active',
      revision: 2,
      parse: { status: 'active', parseRunId: 'parse-run-1' }
    });
    expect(promotingAfter?.training).not.toHaveProperty('runId');
    expect(promotingAfter?.training).not.toHaveProperty('runningItems');
    expect(runningAfter?.training).toMatchObject({ status: 'active', revision: 4 });
    expect(runningAfter?.training).not.toHaveProperty('runId');
    expect(runningAfter?.training).not.toHaveProperty('runningItems');
    expect(activeNoRunIdAfter?.training).toMatchObject({ status: 'active', revision: 1 });
    expect(activeNoRunIdAfter?.training).not.toHaveProperty('runId');
    expect(datasetBAfter?.training).toMatchObject({ status: 'active', revision: 2 });
    expect(datasetBAfter?.training).not.toHaveProperty('runId');
    expect(pausedAfter?.training).toMatchObject({
      status: 'paused_unpaid',
      revision: 1,
      runId: 'paused-run'
    });
    expect(otherAfter?.training).toMatchObject({
      status: 'active',
      revision: 1,
      runId: 'other-run'
    });
    expect(deletedAfter).toBeNull();
  });

  it('only resumes a paused round when resumeFrom matches its current pause identity', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const tmbId = createEntityId();
    const usageId = createEntityId();
    const pausedAt = new Date('2026-12-22T02:00:00.000Z');
    const [pausedDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'resume identity gate',
          nameSortKey: '0:r:1:resume identity gate',
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'paused_unpaid',
            pausedAt,
            usageId,
            revision: 2
          }
        }
      ]
    });

    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: pausedDoc._id,
        mode: {
          kind: 'bump',
          resume: true,
          resumeFrom: { status: 'paused_unpaid', pausedAt: new Date(pausedAt.getTime() + 1) }
        }
      })
    ).toBe(false);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: pausedDoc._id,
        mode: {
          kind: 'bump',
          resume: true,
          resumeFrom: { status: 'paused_capacity', pausedAt }
        }
      })
    ).toBe(false);
    expect((await repo.findById({ id: pausedDoc._id }))?.training).toMatchObject({
      status: 'paused_unpaid',
      pausedAt,
      usageId,
      revision: 2
    });

    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: pausedDoc._id,
        mode: {
          kind: 'bump',
          resume: true,
          resumeFrom: { status: 'paused_unpaid', pausedAt }
        }
      })
    ).toBe(true);
    expect((await repo.findById({ id: pausedDoc._id }))?.training).toMatchObject({
      status: 'active',
      usageId,
      revision: 3
    });
  });
});

describe('DatasetCollectionRepository Mongo index upgrade, explain plans & Phase 1A hybrid isolation', () => {
  it('registers in coreMongoCollections, upgrades legacy indexes in place with zero drift, and hits IXSCAN on hot queries', async () => {
    expect(coreMongoCollections.some((item) => item.name === DatasetColCollectionName)).toBe(true);

    const harness = await createMongoTestHarness({
      collections: [datasetCollectionMongoCollection]
    });
    try {
      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: datasetCollectionMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, fileId: 1 } },
          { key: { teamId: 1, datasetId: 1, parentId: 1, updateTime: -1 } },
          {
            key: { teamId: 1, datasetId: 1, parentId: 1, nameSortKey: 1, _id: 1 },
            options: { name: 'fg_dataset_col_parent_name_sort', background: true }
          },
          { key: { teamId: 1, datasetId: 1, type: 1, parentId: 1, inheritPermission: 1, _id: 1 } },
          { key: { teamId: 1, datasetId: 1, 'tags.tagId': 1, 'tags.value': 1 } },
          { key: { teamId: 1, datasetId: 1, 'tags.tagId': 1 } },
          { key: { teamId: 1, datasetId: 1, createTime: 1 } },
          {
            key: { datasetId: 1, externalFileId: 1 },
            options: {
              unique: true,
              partialFilterExpression: { externalFileId: { $exists: true } }
            }
          },
          {
            key: { teamId: 1, datasetId: 1, forbid: 1, _id: 1 },
            options: { partialFilterExpression: { forbid: true } }
          },
          {
            key: { 'training.status': 1, 'training.pausedAt': 1, _id: 1 },
            options: {
              name: 'fg_dataset_collection_training_pause',
              partialFilterExpression: { 'training.status': { $exists: true } }
            }
          }
        ]
      });

      const repo = injectRepo(DatasetCollectionRepoToken);
      const model = harness.client.model(DatasetColCollectionName);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const tagId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc 1',
            nameSortKey: '0:d:1:doc 1',
            forbid: true,
            tags: [{ tagId, value: 'alpha' }]
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc 2',
            nameSortKey: '0:d:1:doc 2',
            tags: [{ tagId, value: 'beta' }]
          }
        ]
      });

      const scope = { teamId, datasetId };
      const page = { ...scope, inclusive: false, limit: 1 };
      await expect(
        repo.listRebuildCollections({ ...page, collectionId: '' })
      ).rejects.toMatchObject({ name: 'BSONError' });
      const [first] = await repo.listRebuildCollections(page);
      const cursor = { ...page, collectionId: first._id };
      expect(await repo.listRebuildCollections({ ...cursor, inclusive: true })).toEqual([first]);
      const [second] = await repo.listRebuildCollections(cursor);
      expect(second._id).not.toBe(first._id);
      for (const params of [page, cursor]) {
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listRebuildCollections(params)
        });
        expect(explain.usesIndex('fg_dataset_col_rebuild_page')).toBe(true);
      }

      const training = {
        status: 'active' as const,
        revision: 1,
        usageId: createEntityId(),
        runId: 'before',
        runningItems: { [createEntityId()]: TrainingModeEnum.index }
      };
      const rebuildScope = { teamId, datasetId: createEntityId() };
      const [active, deleted, other] = await repo.createMany({
        items: ['active', 'deleted', 'other'].map((name) => ({
          ...rebuildScope,
          tmbId,
          name,
          nameSortKey: name,
          type: DatasetCollectionTypeEnum.file,
          imageIndex: true,
          training
        }))
      });
      expect(await repo.markForDeletion({ ...rebuildScope, collectionIds: [deleted._id] })).toBe(1);
      await repo.prepareRebuildCollections({
        ...rebuildScope,
        ids: [active._id, deleted._id],
        disableImageIndex: true
      });
      const prepared = await repo.findById({ id: active._id });
      expect(prepared?.training).toEqual({
        status: 'active',
        revision: 1,
        usageId: training.usageId
      });
      expect(prepared?.imageIndex).toBe(false);
      expect((await repo.findById({ id: other._id }))?.training).toMatchObject(training);
      // 软删本身会移除 training，保留下来的图片索引开关可验证重建跳过了该文档。
      const raw = await model.collection.findOne({ _id: new Types.ObjectId(deleted._id) });
      expect(raw?.imageIndex).toBe(true);

      // 1. 名称排序分页命中 fg_dataset_col_parent_name_sort，无 COLLSCAN
      const explainNameSort = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listPage({
            filter: { teamId, datasetId, parentScope: { kind: 'root' } },
            sortBy: 'name',
            sortOrder: 'asc',
            offset: 0,
            limit: 10
          })
      });
      expect(explainNameSort.explain.hasCollscan).toBe(false);
      expect(explainNameSort.explain.usesIndex('fg_dataset_col_parent_name_sort')).toBe(true);

      // 2. 禁用集合查询命中 forbid 部分索引，无 COLLSCAN
      const explainForbid = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listForbidIdsByDatasets({ teamId, datasetIds: [datasetId] })
      });
      expect(explainForbid.explain.hasCollscan).toBe(false);
      expect(explainForbid.explain.usesIndex('teamId_1_datasetId_1_forbid_1__id_1')).toBe(true);

      // 3. 移除已退役的 3 键旧索引后，纯 tagId 标签预筛无需 hint 仍前缀命中 4 键复合索引，无 COLLSCAN
      await model.collection.dropIndex('teamId_1_datasetId_1_tags.tagId_1');
      const explainTag = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listTagPrefilterCandidates({
            teamId,
            datasetId,
            requiredAllTagIds: [tagId]
          })
      });
      expect(explainTag.explain.hasCollscan).toBe(false);
      expect(explainTag.explain.usesIndex('teamId_1_datasetId_1_tags.tagId_1_tags.value_1')).toBe(
        true
      );

      // 3. 团队活跃训练分页命中 fg_dataset_col_team_train_id，等值前缀后按 _id 无阻塞排序
      const firstTrainingPage = await repo.listActiveTeamTrainingPage({ teamId, limit: 1 });
      const afterId = firstTrainingPage.nextCursor;
      expect(afterId).toBeDefined();
      if (!afterId) throw new Error('Expected next training cursor');
      for (const params of [
        { teamId, limit: 1 },
        { teamId, afterId, limit: 1, includeParsing: true }
      ]) {
        const explainTraining = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listActiveTeamTrainingPage(params)
        });
        expect(explainTraining.explain.hasCollscan).toBe(false);
        expect(explainTraining.explain.usesIndex('fg_dataset_col_team_train_id')).toBe(true);
        expect(explainTraining.explain.hasSort).toBe(false);
      }
      // datasetIds 分支由 Mongoose 自动补 deleteTime: null 后命中 fg_dataset_col_rebuild_page，
      // 等值约束团队/知识库/未删除后按 _id 无阻塞排序（首屏与 afterId 续页同形）。
      const firstDatasetTrainingPage = await repo.listActiveTeamTrainingPage({
        teamId,
        datasetIds: [rebuildScope.datasetId],
        limit: 1
      });
      const datasetTrainingAfterId = firstDatasetTrainingPage.nextCursor;
      expect(datasetTrainingAfterId).toBeDefined();
      for (const params of [
        { teamId, datasetIds: [rebuildScope.datasetId], limit: 1 },
        {
          teamId,
          datasetIds: [rebuildScope.datasetId],
          limit: 1,
          includeParsing: true
        },
        ...(datasetTrainingAfterId
          ? [
              {
                teamId,
                datasetIds: [rebuildScope.datasetId],
                afterId: datasetTrainingAfterId,
                limit: 1
              },
              {
                teamId,
                datasetIds: [rebuildScope.datasetId],
                afterId: datasetTrainingAfterId,
                limit: 1,
                includeParsing: true
              }
            ]
          : [])
      ]) {
        const explainTrainingByDatasetIds = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listActiveTeamTrainingPage(params)
        });
        expect(explainTrainingByDatasetIds.explain.hasCollscan).toBe(false);
        expect(explainTrainingByDatasetIds.explain.usesIndex('fg_dataset_col_rebuild_page')).toBe(
          true
        );
        expect(explainTrainingByDatasetIds.explain.hasSort).toBe(false);
        const stats = explainTrainingByDatasetIds.explain.explain.executionStats;
        // explain 捕获不带 limit 的同 filter 查询：仅扫描目标知识库内有限文档（2 个活跃集合），不扩大扫描量。
        expect(stats.nReturned).toBeLessThanOrEqual(2);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(2);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(2);
      }

      // 4. 副本读必须显式透传 readPreference='secondaryPreferred' 与 readConcern={ level: 'local' }，
      //    审计展示默认主库读、仅在 useReadReplica=true 时切从库，
      //    活跃事务内不注入命令级 readConcern 且批量写强制 ordered: true
      const findSpy = vi.spyOn(model, 'find');
      const findOneSpy = vi.spyOn(model, 'findOne');
      const modelBulkWriteSpy = vi.spyOn(model, 'bulkWrite');
      const getCallOptions = (spy: { mock: { lastCall?: unknown[] } }) =>
        spy.mock.lastCall?.[2] as { readPreference?: unknown; readConcern?: unknown } | undefined;
      const getBulkWriteOptions = (spy: { mock: { lastCall?: unknown[] } }) =>
        spy.mock.lastCall?.[1] as { ordered?: unknown } | undefined;
      try {
        await repo.findRecallSourcesByIds({ ids: [createEntityId()], useReadReplica: true });
        expect(getCallOptions(findSpy)).toMatchObject({
          readPreference: 'secondaryPreferred',
          readConcern: { level: 'local' }
        });

        await repo.listAuditDisplaysByIds({ teamId, ids: [createEntityId()] });
        expect(getCallOptions(findSpy)?.readPreference).toBeUndefined();
        expect(getCallOptions(findSpy)?.readConcern).toBeUndefined();

        await repo.listAuditDisplaysByIds({
          teamId,
          ids: [createEntityId()],
          useReadReplica: true
        });
        expect(getCallOptions(findSpy)).toMatchObject({
          readPreference: 'secondaryPreferred',
          readConcern: { level: 'local' }
        });

        await runInTransaction(
          (tx) =>
            repo.findRecallSourcesByIds({ ids: [createEntityId()], useReadReplica: true, tx }),
          { repos: [DatasetCollectionRepoToken] }
        );
        expect(getCallOptions(findSpy)?.readConcern).toBeUndefined();
        expect(getCallOptions(findSpy)?.readPreference).toBeUndefined();

        await repo.findActiveTrainingForReconcile({ collectionId: createEntityId() });
        expect(getCallOptions(findOneSpy)).toMatchObject({
          readPreference: 'primary'
        });
        expect(getCallOptions(findOneSpy)?.readConcern).toBeUndefined();

        const updateTargetId = createEntityId();
        await repo.bulkUpdateParents({
          teamId,
          updates: [{ id: updateTargetId, parentId: null, apiFileParentId: null }]
        });
        expect(getBulkWriteOptions(modelBulkWriteSpy)?.ordered).toBe(false);

        await runInTransaction(
          (tx) =>
            repo.bulkUpdateParents({
              teamId,
              updates: [{ id: updateTargetId, parentId: null, apiFileParentId: null }],
              tx
            }),
          { repos: [DatasetCollectionRepoToken] }
        );
        expect(getBulkWriteOptions(modelBulkWriteSpy)?.ordered).toBe(true);
      } finally {
        findSpy.mockRestore();
        findOneSpy.mockRestore();
        modelBulkWriteSpy.mockRestore();
      }

      // 复用两条索引样本，跨过批次边界后回滚，所有页面都应继续可用。
      await repo.createMany({
        items: Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE - 1 }, (_, i) => ({
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: String(i),
          nameSortKey: String(i)
        }))
      });
      const writes = vi.spyOn(model, 'updateMany');
      try {
        await expect(
          runInTransaction(
            async (tx) => {
              for await (const batch of repo.iterateActiveDeletionBatches({ ...scope, tx })) {
                const collectionIds = batch.map((row) => row._id);
                expect(await repo.markForDeletion({ ...scope, collectionIds, tx })).toBe(
                  batch.length
                );
              }
              expect(await repo.listRebuildCollections({ ...page, tx })).toEqual([]);
              throw new Error('rollback marks');
            },
            { repos: [DatasetCollectionRepoToken] }
          )
        ).rejects.toThrow('rollback marks');
        expect(writes).toHaveBeenCalledTimes(2);
        expect(writes.mock.calls[0][0]).toHaveProperty(
          '_id.$in.length',
          MAX_MONGO_INSERT_CHUNK_SIZE
        );
        expect(writes.mock.calls[1][0]).toHaveProperty('_id.$in.length', 1);
        expect(await repo.listDeletingIds(scope)).toEqual([]);
      } finally {
        writes.mockRestore();
      }
      const scan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateActiveDeletionBatches(scope))
      });
      expect(scan.explain.usesIndex('fg_dataset_col_parent_name_sort')).toBe(true);
      expect(scan.explain.hasSort).toBe(false);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx on first line', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId }),
        () => injectRepo(DatasetCollectionRepoToken).countByDataset({ teamId, datasetId }),
        () => injectRepo(DatasetCollectionRepoToken).deleteByIds({ collectionIds: [collectionId] })
      ],
      expectedMessagePattern: /OceanBase DatasetCollectionRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [datasetCollectionMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetCollectionRepoToken);
        const tmbId = createEntityId();
        const [created] = await runInTransaction(
          (tx) =>
            repo.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  datasetId,
                  type: DatasetCollectionTypeEnum.file,
                  name: 'Hybrid Collection',
                  nameSortKey: '0:h:1:hybrid collection'
                }
              ],
              tx
            }),
          { repos: [DatasetCollectionRepoToken] }
        );
        expect(created.name).toBe('Hybrid Collection');

        // 即使输入为空数组或非法 ID，首行 readOpts/txOpts 仍必须 fail-closed 拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((tx) =>
          repo.listRebuildCollections({
            teamId: 'invalid',
            datasetId,
            inclusive: false,
            limit: 1,
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repo.prepareRebuildCollections({
            teamId,
            datasetId,
            ids: [],
            disableImageIndex: true,
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repo.listDatasetDeletionBatch({ teamId: 'invalid', datasetId, tx })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repo.markForDeletion({ teamId, datasetId, collectionIds: [], tx })
        );
        await assertRejectsOceanBaseTx((tx) =>
          repo.iterateActiveDeletionBatches({ teamId, datasetId: 'invalid', tx }).next()
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findById({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSyncPlanSnapshotsByDataset({ teamId: 'invalid', datasetId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findExistingIds({ teamId: 'invalid', ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listAuditDisplaysByIds({ teamId: 'invalid', ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.markIndependent({
            teamId: 'invalid',
            datasetId: 'invalid',
            collectionIds: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByIds({ collectionIds: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.bulkRename({ teamId: 'invalid', datasetId: 'invalid', items: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.bulkUpdateParents({ teamId: 'invalid', updates: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listPage({
            filter: { teamId: 'invalid', datasetId: 'invalid' },
            sortBy: 'updateTime',
            sortOrder: 'desc',
            offset: 0,
            limit: 10,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.pauseTeamTrainingCollections({
            teamId: 'invalid',
            collectionIds: [],
            status: 'paused_unpaid',
            pausedAt: new Date(),
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.revokeActiveTrainingCollections({
            teamId: 'invalid',
            collectionIds: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listActiveTeamTrainingPage({
            teamId: 'invalid',
            limit: 10,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx(async (obTx) => {
          for await (const _ of repo.iterateArchiveItemsByParentIds({
            teamId: 'invalid',
            datasetId: 'invalid',
            parentIds: [],
            tx: obTx
          })) {
            // unreachable
          }
        });
        await assertRejectsOceanBaseTx(async (obTx) => {
          for await (const _ of repo.iterateActiveTrainingIds({
            teamId: 'invalid',
            tx: obTx
          })) {
            // unreachable
          }
        });
      }
    });
  }, 60_000);
});
