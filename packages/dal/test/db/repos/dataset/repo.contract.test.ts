import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChunkSettingModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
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
  DatasetCollectionName,
  datasetMongoCollection
} from '../../../../db/repos/dataset/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [datasetMongoCollection]
});

describe.each(backends)('DatasetRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('重建锁兼容历史模型 ID，拒绝换模、重建中和已删除的库，坏断点不能当作任务结束', async () => {
    const teamId = createEntityId();
    const vectorModelId = '507f1f77bcf86cd799439021';
    const next = {
      kind: 'embedding' as const,
      runId: createEntityId(),
      step: 0,
      affectedDataCount: 0,
      vectorModelId,
      tmbId: createEntityId(),
      disableImageIndex: false
    };
    for (const stored of [new Types.ObjectId(vectorModelId), vectorModelId.toUpperCase()]) {
      const _id = new Types.ObjectId();
      const scope = { teamId, datasetId: _id.toHexString() };
      await ctx.insertRawRow({
        table: DatasetCollectionName,
        row: { _id, teamId: new Types.ObjectId(teamId), vectorModelId: stored }
      });
      expect(await repo.lockForIndexWrite({ ...scope, vectorModelId })).toBe(true);
      expect(await repo.lockForIndexWrite({ ...scope, vectorModelId: createEntityId() })).toBe(
        false
      );
      expect(await repo.advanceRebuildTask({ ...scope, next })).toBe(true);
      expect(await repo.lockForIndexWrite({ ...scope, vectorModelId })).toBe(false);
      expect(await repo.findRebuildTask(scope)).toEqual({ ...next, updatedAt: expect.any(Date) });
    }
    for (const deleteTime of [new Date(), null]) {
      const _id = new Types.ObjectId();
      const scope = { teamId, datasetId: _id.toHexString() };
      await ctx.insertRawRow({
        table: DatasetCollectionName,
        row: {
          _id,
          teamId: new Types.ObjectId(teamId),
          deleteTime,
          rebuildTask: { ...next, updatedAt: 'invalid' }
        }
      });
      if (deleteTime) {
        expect(await repo.findRebuildTask(scope)).toBeUndefined();
        expect(await repo.advanceRebuildTask({ ...scope, expected: next })).toBe(false);
      } else {
        await expect(repo.findRebuildTask(scope)).rejects.toBeInstanceOf(DbRecordCorruptedError);
      }
    }
  });

  it('权限任务只接受本库当前批次，普通查询仅返回切换方向', async () => {
    const teamId = createEntityId();
    const { _id: datasetId } = await repo.create({
      data: { teamId, tmbId: createEntityId(), name: 'switch' }
    });
    const scope = { teamId, datasetId };
    const task = {
      enable: true,
      progress: { runId: createEntityId(), step: 0, managed: { patch: { permissionSync: true } } }
    };
    expect(
      await repo.advancePermissionTask({ ...scope, teamId: createEntityId(), next: task })
    ).toBe(false);
    expect(await repo.advancePermissionTask({ ...scope, datasetId: 'bad-id', next: task })).toBe(
      false
    );
    expect(await repo.advancePermissionTask({ ...scope, teamId: 'bad-id', next: task })).toBe(
      false
    );
    expect(await repo.advancePermissionTask({ ...scope, next: task })).toBe(true);
    expect(await repo.advancePermissionTask({ ...scope, next: task })).toBe(false);
    expect((await repo.findById({ id: datasetId }))?.collectionPermissionTask).toEqual({
      enable: true
    });
    expect(await repo.findCollectionPermissionFlag(scope)).toEqual({
      _id: datasetId,
      collectionPermissionEnabled: false,
      collectionPermissionTask: { enable: true }
    });
    expect((await repo.iteratePermissionTasks(600000).next()).done).toBe(true);
    const next = {
      enable: true,
      progress: { ...task.progress, step: 1, building: true, source: 'snapshot' }
    };
    expect(await repo.advancePermissionTask({ ...scope, expected: task, next })).toBe(true);
    expect(await repo.advancePermissionTask({ ...scope, expected: task })).toBe(false);
    expect(
      await repo.advancePermissionTask({ ...scope, expected: { ...next, enable: false } })
    ).toBe(false);
    expect(await repo.advancePermissionTask({ ...scope, expected: next })).toBe(true);
    expect(await repo.findCollectionPermissionFlag(scope)).toEqual({
      _id: datasetId,
      collectionPermissionEnabled: true
    });
    await repo.markDeleted({ teamId, datasetIds: [datasetId], deleteTime: new Date() });
    expect(await repo.advancePermissionTask({ ...scope, next: task })).toBe(false);
  });

  it('creates datasets preserving optional avatar/ancestorIds invariants, updates partial config/apiDatasetServer, and clears VLM', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const presetId = createEntityId();

    const created = await repo.create({
      data: {
        _id: presetId,
        teamId: teamId.toUpperCase(),
        tmbId,
        name: 'API Docs',
        type: DatasetTypeEnum.apiDataset,
        vectorModelId: 'vec-1',
        agentModelId: 'llm-1',
        vlmModelId: 'vlm-1',
        vlmModel: 'legacy-vlm',
        apiDatasetServer: {
          apiServer: {
            baseUrl: 'example.com/api',
            authorization: 'secret-token-value',
            basePath: '/root'
          },
          permissionSync: true
        }
      }
    });

    expect(created._id).toBe(presetId);
    expect(created.teamId).toBe(teamId);
    expect(created.tmbId).toBe(tmbId);
    expect(created.parentId).toBeNull();
    expect(created.avatar).toBeUndefined();
    expect(created.ancestorIds).toBeUndefined();
    expect(created.apiDatasetServer).toEqual({
      apiServer: {
        baseUrl: 'https://example.com/api',
        authorization: 'secret-token-value',
        basePath: '/root'
      },
      permissionSync: true
    });

    // 局部更新 apiDatasetServerPatch 必须保留未提交的兄弟敏感凭据字段，并支持 clearVlmModel 同时清除 vlmModelId 与旧 vlmModel
    const updated = await repo.updateConfigById({
      id: presetId,
      data: {
        name: 'API Docs Updated',
        clearVlmModel: true,
        chunkSettings: {
          chunkSettingMode: ChunkSettingModeEnum.custom,
          imageIndex: true
        },
        apiDatasetServerPatch: {
          apiServer: {
            baseUrl: 'new.example.com/v2'
          }
        }
      }
    });
    expect(updated).toBe(true);

    const afterUpdate = await repo.findById({ id: presetId, teamId, activeOnly: true });
    expect(afterUpdate?.name).toBe('API Docs Updated');
    expect(afterUpdate?.vlmModelId).toBeUndefined();
    expect(afterUpdate?.vlmModel).toBeUndefined();
    expect(afterUpdate?.apiDatasetServer?.apiServer?.baseUrl).toBe('https://new.example.com/v2');
    expect(
      afterUpdate?.apiDatasetServer?.apiServer?.authorization === 'secret-token-value',
      'omitted sibling credential must remain intact after partial dotted patch'
    ).toBe(true);
    expect(afterUpdate?.apiDatasetServer?.permissionSync).toBe(true);
    expect(afterUpdate?.chunkSettings?.chunkSettingMode).toBe(ChunkSettingModeEnum.custom);

    // 存在性、窄读及非法 ID 守卫
    expect(await repo.existsActive({ id: presetId, teamId })).toBe(true);
    expect(await repo.existsActive({ id: presetId, teamId: createEntityId() })).toBe(false);
    expect(await repo.existsActive({ id: 'bad', teamId })).toBe(false);
    expect(await repo.findNameById({ id: presetId, teamId })).toEqual({
      _id: presetId,
      name: 'API Docs Updated'
    });
    expect(await repo.findActiveDetailRefById({ id: presetId, teamId })).toEqual({
      _id: presetId,
      avatar: undefined,
      name: 'API Docs Updated',
      vectorModelId: 'vec-1',
      vectorModel: undefined
    });
    expect(await repo.findActiveSearchTargetById({ datasetId: presetId, teamId })).toEqual({
      _id: presetId,
      teamId,
      name: 'API Docs Updated',
      type: DatasetTypeEnum.apiDataset,
      vectorModelId: 'vec-1',
      vectorModel: undefined,
      vlmModelId: undefined,
      vlmModel: undefined
    });
  });

  it('claims only the current pending website once within its team', async () => {
    const teamId = createEntityId();
    const updateTime = new Date();
    const scope = { teamId, updateTime };
    const website = {
      teamId: new Types.ObjectId(teamId),
      updateTime,
      type: DatasetTypeEnum.websiteDataset
    };
    for (const fields of [
      {},
      { websiteRebuildPending: true, deleteTime: new Date() },
      { websiteRebuildPending: true, type: DatasetTypeEnum.dataset }
    ]) {
      const _id = new Types.ObjectId();
      await ctx.insertRawRow({ table: DatasetCollectionName, row: { _id, ...website, ...fields } });
      expect(await repo.consumeWebsiteRebuild({ ...scope, datasetId: _id.toHexString() })).toBe(
        false
      );
    }

    const _id = new Types.ObjectId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: { _id, ...website, websiteRebuildPending: true }
    });
    const claim = { ...scope, datasetId: _id.toHexString() };
    await expect(
      repo.consumeWebsiteRebuild({ ...claim, datasetId: 'invalid' })
    ).rejects.toMatchObject({ name: 'BSONError' });
    expect(await repo.consumeWebsiteRebuild({ ...claim, teamId: createEntityId() })).toBe(false);
    expect(await repo.consumeWebsiteRebuild({ ...claim, updateTime: new Date(0) })).toBe(false);
    expect(await repo.consumeWebsiteRebuild(claim)).toBe(true);
    expect(await repo.consumeWebsiteRebuild(claim)).toBe(false);
  });

  it('advances a due schedule only once and never revives a disabled or deleted dataset', async () => {
    const teamId = createEntityId();
    const { _id: datasetId } = await repo.create({
      data: { teamId, tmbId: createEntityId(), name: 'sync', autoSync: true }
    });
    const [plan] = await Array.fromAsync(repo.iterateAutoSyncSchedules());
    expect(plan?.nextSyncAt).toBeInstanceOf(Date);
    const claim = { datasetId, expected: plan.nextSyncAt!, next: new Date(Date.now() + 172800000) };
    await expect(
      runInTransaction(
        async (tx) => {
          expect(await repo.advanceAutoSync({ ...claim, tx })).toBe(true);
          throw new Error('rollback sync');
        },
        { repos: [DatasetRepoToken] }
      )
    ).rejects.toThrow('rollback sync');
    expect(await repo.advanceAutoSync(claim)).toBe(true);
    expect(await repo.advanceAutoSync(claim)).toBe(false);

    await repo.setAutoSync({ datasetId, autoSync: false });
    expect(await repo.advanceAutoSync({ ...claim, expected: null })).toBe(false);
    expect(await Array.fromAsync(repo.iterateAutoSyncSchedules())).toEqual([]);
    await repo.updateConfigById({ id: datasetId, data: { autoSync: true } });
    expect(await Array.fromAsync(repo.iterateAutoSyncSchedules([datasetId]))).toHaveLength(1);
    await repo.markDeleted({ teamId, datasetIds: [datasetId], deleteTime: new Date() });
    expect(await Array.fromAsync(repo.iterateAutoSyncSchedules())).toEqual([]);
    expect(await Array.fromAsync(repo.iterateDeletionRoots())).toEqual([
      { _id: datasetId, teamId }
    ]);
  });

  it('supports directory hierarchy, ancestorIds partial index, move/rewrite, and resource tree permission adapter queries', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    const rootFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.folder,
        name: 'Root Folder',
        ancestorIds: []
      }
    });
    const childFolder = await repo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.folder,
        parentId: rootFolder._id,
        ancestorIds: [rootFolder._id],
        name: 'Child Folder'
      }
    });
    const leafDataset = await repo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        parentId: childFolder._id,
        name: 'Leaf KB',
        avatar: '/imgs/leaf.png'
      }
    });

    expect(
      await repo.listActiveDescendantFolderIdsByAncestor({ teamId, ancestorId: rootFolder._id })
    ).toEqual([childFolder._id]);
    expect(
      await repo.hasActiveChildInFolders({
        teamId,
        folderIds: [childFolder._id],
        datasetIds: [leafDataset._id]
      })
    ).toBe(true);
    expect(
      await repo.hasActiveChildInFolders({
        teamId,
        folderIds: [rootFolder._id],
        datasetIds: [leafDataset._id]
      })
    ).toBe(false);

    const directChildren = await repo.listDirectTreeChildren({
      teamId,
      parentIds: [rootFolder._id, childFolder._id]
    });
    expect(directChildren).toHaveLength(2);
    expect(directChildren.map((node) => node._id).sort()).toEqual(
      [childFolder._id, leafDataset._id].sort()
    );

    expect(
      await repo.setInheritPermission({
        id: childFolder._id,
        teamId,
        inheritPermission: false
      })
    ).toBe(true);
    expect(
      await repo.moveById({
        id: childFolder._id,
        parentId: null,
        ancestorIds: [],
        inheritPermission: true
      })
    ).toBe(true);
    await repo.bulkUpdateFolderAncestorIds({
      teamId,
      updates: [{ id: childFolder._id, ancestorIds: [rootFolder._id] }]
    });

    const folderPath = await repo.findFolderPathNodeById({
      id: childFolder._id,
      teamId,
      activeOnly: true
    });
    expect(folderPath).toEqual({
      _id: childFolder._id,
      parentId: null,
      name: 'Child Folder'
    });

    const hierarchy = await repo.listFolderHierarchyNodes({
      teamId,
      ids: [childFolder._id],
      activeOnly: true
    });
    expect(hierarchy).toEqual([
      {
        _id: childFolder._id,
        parentId: null,
        type: DatasetTypeEnum.folder,
        ancestorIds: [rootFolder._id]
      }
    ]);

    const deleteIds = await repo.listSubtreeNodesByParent({
      teamId,
      parentId: childFolder._id,
      view: 'id'
    });
    expect(deleteIds).toEqual([{ _id: leafDataset._id }]);

    const deleteStates = await repo.listSubtreeNodesByParent({
      teamId,
      parentId: childFolder._id,
      view: 'deleteState'
    });
    expect(deleteStates).toEqual([{ _id: leafDataset._id, deleteTime: null }]);

    const deleteNodes = await repo.listSubtreeNodesByParent({
      teamId,
      parentId: childFolder._id,
      view: 'deleteCleanup'
    });
    expect(deleteNodes).toEqual([
      {
        _id: leafDataset._id,
        teamId,
        avatar: '/imgs/leaf.png'
      }
    ]);
    expect(await repo.findSubtreeNodeById({ id: leafDataset._id, view: 'deleteCleanup' })).toEqual({
      _id: leafDataset._id,
      teamId,
      avatar: '/imgs/leaf.png'
    });
  });

  it('supports list/listV2 access scopes, regex-escaped search, admin pagination, and explicit counts', async () => {
    const teamId = createEntityId();
    const ownerTmbId = createEntityId();
    const otherTmbId = createEntityId();

    const normalDs = await repo.create({
      data: {
        teamId,
        tmbId: otherTmbId,
        name: 'Product [v2] Guide',
        intro: 'Core docs',
        type: DatasetTypeEnum.dataset,
        updateTime: new Date('2026-01-02T00:00:00.000Z')
      }
    });
    const apiDs = await repo.create({
      data: {
        teamId,
        tmbId: otherTmbId,
        name: 'External API',
        type: DatasetTypeEnum.apiDataset,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://api.example.com' }
        },
        updateTime: new Date('2026-01-03T00:00:00.000Z')
      }
    });
    const folderDs = await repo.create({
      data: {
        teamId,
        tmbId: ownerTmbId,
        name: 'Shared Folder',
        type: DatasetTypeEnum.folder,
        ancestorIds: [],
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    });
    const deletedDs = await repo.create({
      data: {
        teamId,
        tmbId: ownerTmbId,
        name: 'Soft Deleted',
        type: DatasetTypeEnum.dataset,
        deleteTime: new Date('2026-01-04T00:00:00.000Z')
      }
    });

    // teamOwnerWithoutApiDataset 放行普通知识库，同时收窄外部 API 知识库到 ACL/owner
    const ownerScoped = await repo.listActiveForList({
      teamId,
      access: {
        kind: 'teamOwnerWithoutApiDataset',
        ownerTmbId,
        datasetIds: []
      },
      parentScope: { kind: 'exact', parentId: null }
    });
    expect(ownerScoped.map((item) => item._id)).toEqual([normalDs._id, folderDs._id]);

    // searchKey 转义正则特殊字符
    const searched = await repo.findActivePageForList({
      teamId,
      access: { kind: 'all' },
      parentScope: { kind: 'any' },
      searchKey: '[v2]',
      offset: 0,
      limit: 10
    });
    expect(searched.total).toBe(1);
    expect(searched.list[0]?._id).toBe(normalDs._id);

    // limit: 0 绝不触发 Mongo 全表无界扫描
    const zeroLimitPage = await repo.findActivePageForList({
      teamId,
      access: { kind: 'all' },
      parentScope: { kind: 'any' },
      offset: 0,
      limit: 0
    });
    expect(zeroLimitPage).toEqual({ total: 3, list: [] });

    // 管理员分页不含软删除过滤，包含已软删除记录
    const adminPage = await repo.findAdminPage({
      teamId,
      offset: 0,
      limit: 10,
      useReadReplica: true
    });
    expect(adminPage.total).toBe(4);
    expect(adminPage.list.map((row) => row._id)).toContain(deletedDs._id);

    // count 不隐式加 deleteTime: null（与历史 teamLimit / residualCheck / getDatasetStats 1:1）
    expect(await repo.count({ teamId })).toBe(4);
    expect(await repo.count({ teamId, excludeFolder: true })).toBe(3);
    expect(await repo.count({ teamId, excludeFolder: true, activeOnly: true })).toBe(2);
    expect(await repo.count({ teamId, type: DatasetTypeEnum.folder })).toBe(1);
    expect(await repo.count({ teamIds: [teamId, createEntityId()] })).toBe(4);
    expect(await repo.count({ type: DatasetTypeEnum.apiDataset, useReadReplica: true })).toBe(1);
    expect(apiDs._id).toBeTruthy();
  });

  it('supports heterogeneous BSON ObjectId/string model references, CAS updates, embedding switch, and vectorData CAS', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const agentOid = new Types.ObjectId();
    const vlmUpper = createEntityId().toUpperCase();
    const vectorOid = new Types.ObjectId();
    const nextAgentId = createEntityId();

    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(datasetId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'Legacy Heterogeneous Model Dataset',
        vectorModelId: vectorOid,
        vectorModel: 'legacy-vec',
        agentModelId: agentOid,
        vlmModelId: vlmUpper,
        vlmModel: 'legacy-vlm',
        deleteTime: null
      }
    });

    // 普通读接口自动将 BSON ObjectId 模型 ID 归一为字符串
    const full = await repo.findById({ id: datasetId, teamId, activeOnly: true });
    expect(full?.vectorModelId).toBe(vectorOid.toHexString());
    expect(full?.agentModelId).toBe(agentOid.toHexString());
    expect(full?.vlmModelId).toBe(vlmUpper);

    // 批量替换投影开关：includeLegacyModelNames=false 时不返回旧 vectorModel / vlmModel 字段
    const batchSwitchRow = await repo.findActiveForEmbeddingSwitch({
      teamId,
      datasetId,
      excludeFolder: true,
      includeLegacyModelNames: false
    });
    expect(batchSwitchRow?.vectorModel).toBeUndefined();
    expect(batchSwitchRow?.vlmModel).toBeUndefined();
    expect(batchSwitchRow?.vectorModelId).toBe(vectorOid.toHexString());

    // 模型引用流式查询大小写不敏感命中大写字符串与 BSON ObjectId
    const refsByUpper: string[] = [];
    for await (const row of repo.iterateModelReferences({
      teamId,
      modelIds: [vlmUpper.toLowerCase()]
    })) {
      refsByUpper.push(row._id);
      expect(row.agentModelIdCas).toEqual({ kind: 'entityId', value: agentOid.toHexString() });
      expect(row.vlmModelIdCas).toEqual({ kind: 'string', value: vlmUpper });
    }
    expect(refsByUpper).toEqual([datasetId]);

    const replacementRow = await repo.findModelReplacementRow({ teamId, datasetId });
    expect(replacementRow).not.toBeNull();

    // 错误的 CAS 类型（string 冒充 entityId）必须拒绝更新
    expect(
      await repo.updateLanguageModelReferences({
        teamId,
        datasetId,
        expected: {
          agentModelId: { kind: 'string', value: agentOid.toHexString() },
          vlmModelId: replacementRow!.vlmModelIdCas
        },
        next: { agentModelId: nextAgentId }
      })
    ).toBe(false);

    // 精确匹配 CAS 类型时成功写回
    expect(
      await repo.updateLanguageModelReferences({
        teamId,
        datasetId,
        expected: {
          agentModelId: replacementRow!.agentModelIdCas,
          vlmModelId: replacementRow!.vlmModelIdCas
        },
        next: { agentModelId: nextAgentId }
      })
    ).toBe(true);

    // vectorData pending CAS 并发防重入
    const t1 = new Date('2026-02-01T00:00:00.000Z');
    const t2 = new Date('2026-02-01T01:00:00.000Z');
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId,
        field: 'pgIndex',
        state: 'pending',
        checkedAt: t1
      })
    ).toBe(true);
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId,
        field: 'pgIndex',
        state: 'pending',
        checkedAt: t2
      })
    ).toBe(false);
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId,
        field: 'pgIndex',
        state: 'ready',
        checkedAt: t2
      })
    ).toBe(true);
    expect(await repo.findActiveVectorData({ teamId, datasetId })).toEqual({
      _id: datasetId,
      vectorData: {
        pgIndex: 'ready',
        pgIndexCheckedAt: t2
      }
    });
  });

  it('protects audit enrichment against invalid teamId, preserves missing teamId in migration batch, and handles dirty legacy records', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const dirtyFolderId = createEntityId();
    const missingTeamIdDocId = createEntityId();
    const corruptedApiDocId = createEntityId();

    // 历史目录脏数据：无 apiServer 却带 permissionSync: true（必须可读以便 update.ts 清除）
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyFolderId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.folder,
        name: 'Dirty Folder',
        apiDatasetServer: { permissionSync: true },
        deleteTime: null
      }
    });

    // 历史缺失 teamId 文档（20261022 向量索引迁移必须收到并显式校验报错）
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(missingTeamIdDocId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'Missing Team',
        deleteTime: null
      }
    });

    // 真正损坏的 apiDatasetServer 字段单行读必须 Fail-Fast 抛 DbRecordCorruptedError，
    // 但仅读取 collectionPermissionEnabled 的窄投影必须隔离该脏字段，不能丢行导致 ACL 短路或锁库崩溃。
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(corruptedApiDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'Corrupted API',
        collectionPermissionEnabled: true,
        apiDatasetServer: 'corrupted-string',
        deleteTime: null
      }
    });

    const lockedDirtyFolder = await repo.lockPermissionUpdateState({
      datasetId: dirtyFolderId,
      teamId
    });
    expect(lockedDirtyFolder?.apiDatasetServer).toEqual({ permissionSync: true });

    // 窄权限标志查询隔离无关脏字段（防止 Warn & Skip 静默丢行绕过 collection ACL，或锁库后崩溃）
    const flagList = await repo.listCollectionPermissionFlagsByIds({
      teamId,
      datasetIds: [corruptedApiDocId]
    });
    expect(flagList).toEqual([{ _id: corruptedApiDocId, collectionPermissionEnabled: true }]);
    expect(
      await repo.findCollectionPermissionFlag({ datasetId: corruptedApiDocId, teamId })
    ).toEqual({ _id: corruptedApiDocId, collectionPermissionEnabled: true });
    expect(
      await repo.lockCollectionPermissionFlag({ datasetId: corruptedApiDocId, teamId })
    ).toEqual({ _id: corruptedApiDocId, collectionPermissionEnabled: true });

    // 权限字段本身损坏时，读和加锁都应返回带记录定位信息的仓储错误。
    const badFlag = { teamId, datasetId: createEntityId() };
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(badFlag.datasetId),
        teamId: new Types.ObjectId(teamId),
        collectionPermissionEnabled: 'broken'
      }
    });
    await expect(repo.findCollectionPermissionFlag(badFlag)).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    await expect(repo.lockCollectionPermissionFlag(badFlag)).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    // 历史无类型 Object 存量兼容：apiDatasetServer 含 null 子字段/半截子配置、空 websiteConfig 或废弃顶层字段脏值时，
    // 读路径必须宽容归一化，避免 findById 500 或 list/ACL 传播静默跳行；顶层非对象脏值仍必须 Fail-Fast。
    const legacyNullServerParentId = createEntityId();
    const legacyNullServerDocId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(legacyNullServerDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: new Types.ObjectId(legacyNullServerParentId),
        type: DatasetTypeEnum.apiDataset,
        name: 'Legacy Null Subfields KB',
        websiteConfig: {},
        apiDatasetServer: {
          apiServer: { baseUrl: 'legacy-api.example.com', authorization: null, basePath: null },
          feishuServer: null,
          yuqueServer: { broken: true },
          dingtalkServer: {
            appKey: 'dk-key',
            userId: 'dk-user',
            appSecret: null,
            workspaceName: null
          },
          permissionSync: true
        },
        apiServer: { malformed: 123 },
        feishuServer: {},
        deleteTime: null
      }
    });
    const loadedLegacyServer = await repo.findById({ id: legacyNullServerDocId, teamId });
    expect(loadedLegacyServer?.websiteConfig).toBeUndefined();
    expect(loadedLegacyServer?.apiServer).toBeUndefined();
    expect(loadedLegacyServer?.feishuServer).toBeUndefined();
    expect(loadedLegacyServer?.apiDatasetServer).toEqual({
      apiServer: { baseUrl: 'https://legacy-api.example.com' },
      dingtalkServer: { appKey: 'dk-key', userId: 'dk-user' },
      permissionSync: true
    });
    expect(
      await repo.listCollectionPermissionStatesByParents({
        teamId,
        parentIds: [legacyNullServerParentId]
      })
    ).toContainEqual(
      expect.objectContaining({
        _id: legacyNullServerDocId,
        apiDatasetServer: { permissionSync: true }
      })
    );
    await expect(repo.findById({ id: corruptedApiDocId, teamId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    // 权限级联与托管标志查询仅消费 permissionSync：目录上残留非对象 apiDatasetServer 不阻断遍历，完整读仍保持严格
    const dirtyServerParentId = createEntityId();
    const dirtyServerFolderId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyServerFolderId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: new Types.ObjectId(dirtyServerParentId),
        type: DatasetTypeEnum.folder,
        name: 'Legacy Corrupted ApiServer Folder',
        inheritPermission: true,
        apiDatasetServer: 'corrupted-non-object-server',
        deleteTime: null
      }
    });
    const dirtyFolderPermStates = await repo.listCollectionPermissionStatesByParents({
      teamId,
      parentIds: [dirtyServerParentId]
    });
    expect(dirtyFolderPermStates).toEqual([
      {
        _id: dirtyServerFolderId,
        parentId: dirtyServerParentId,
        type: DatasetTypeEnum.folder,
        inheritPermission: true
      }
    ]);
    expect(dirtyFolderPermStates[0]?.apiDatasetServer).toBeUndefined();
    const dirtyFolderTypeState = await repo.findTypeAndApiServer({
      datasetId: dirtyServerFolderId,
      teamId
    });
    expect(dirtyFolderTypeState).toEqual({
      _id: dirtyServerFolderId,
      type: DatasetTypeEnum.folder
    });
    expect(dirtyFolderTypeState?.apiDatasetServer).toBeUndefined();
    await expect(repo.findById({ id: dirtyServerFolderId, teamId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    // 成员交接列表保留严格资源身份校验，同时兼容历史缺失 name 的旧目录（展示名归一为空串）
    const namelessTransferOwnerId = createEntityId();
    const namelessTransferFolderId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(namelessTransferFolderId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(namelessTransferOwnerId),
        parentId: null,
        type: DatasetTypeEnum.folder,
        deleteTime: null
      }
    });
    expect(await repo.listTransferItemsByOwner({ teamId, tmbId: namelessTransferOwnerId })).toEqual(
      [
        {
          _id: namelessTransferFolderId,
          name: '',
          type: DatasetTypeEnum.folder,
          deleteTime: null
        }
      ]
    );

    // 删库/权限传播/成员交接关键列表遇到结构损坏行必须 Fail-Fast，不能静默跳行导致漏删或漏同步
    const strictTeamId = createEntityId();
    const strictOwnerId = createEntityId();
    const strictParentId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(strictTeamId),
        tmbId: new Types.ObjectId(strictOwnerId),
        parentId: new Types.ObjectId(strictParentId),
        type: 'unknown-corrupted-type',
        name: 'Corrupted Child',
        inheritPermission: 'not-a-boolean',
        deleteTime: null
      }
    });
    await expect(
      repo.listDirectTreeChildren({ teamId: strictTeamId, parentIds: [strictParentId] })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    await expect(
      repo.listCollectionPermissionStatesByParents({
        teamId: strictTeamId,
        parentIds: [strictParentId]
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    await expect(
      repo.listTransferItemsByOwner({ teamId: strictTeamId, tmbId: strictOwnerId })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    const corruptedParentTeamId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(corruptedParentTeamId),
        tmbId: new Types.ObjectId(strictOwnerId),
        parentId: 'invalid-parent-id',
        type: DatasetTypeEnum.dataset,
        name: 'Corrupted Parent'
      }
    });
    await expect(
      repo.listIdParentsByTeam({ teamId: corruptedParentTeamId })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);

    // 目录窄投影隔离：缺失 name 的旧目录仍能进入 listFolderHierarchyNodes；损坏 ancestorIds 的旧目录仍能进入 findFolderPathNodeById
    const namelessFolderId = createEntityId();
    const dirtyAncestorFolderId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(namelessFolderId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: null,
        type: DatasetTypeEnum.folder,
        ancestorIds: [],
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyAncestorFolderId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: null,
        type: DatasetTypeEnum.folder,
        name: 'Dirty Ancestor Folder',
        ancestorIds: ['not-an-object-id'],
        deleteTime: null
      }
    });
    const hierarchyNodes = await repo.listFolderHierarchyNodes({
      teamId,
      ids: [namelessFolderId]
    });
    expect(hierarchyNodes).toEqual([
      {
        _id: namelessFolderId,
        parentId: null,
        type: DatasetTypeEnum.folder,
        ancestorIds: []
      }
    ]);
    expect(await repo.findFolderPathNodeById({ id: dirtyAncestorFolderId, teamId })).toEqual({
      _id: dirtyAncestorFolderId,
      parentId: null,
      name: 'Dirty Ancestor Folder'
    });

    // 审计补查：非法 teamId 必须抛错而不是静默返回 []；
    // 顶层 BSON ObjectId 头像与非字符串脏展示字段必须保留身份和删除状态，绝不静默丢行误标 deleted: true。
    const objectIdAvatar = new Types.ObjectId();
    const legacyModelOid = createEntityId();
    const bsonAvatarDocId = createEntityId();
    const dirtyDisplayDocId = createEntityId();
    const nonDateDeletedDocId = createEntityId();
    const falsyDeleteTimeDocId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(bsonAvatarDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: new Types.ObjectId(dirtyFolderId),
        type: DatasetTypeEnum.dataset,
        name: 'BSON Avatar KB',
        avatar: objectIdAvatar,
        vectorModelId: new Types.ObjectId(legacyModelOid),
        vlmModelId: new Types.ObjectId(legacyModelOid),
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyDisplayDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: new Types.ObjectId(dirtyFolderId),
        type: 123,
        name: { corrupted: true },
        avatar: { broken: true },
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(nonDateDeletedDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: null,
        type: DatasetTypeEnum.dataset,
        name: 'String DeleteTime KB',
        deleteTime: '2026-01-01T00:00:00.000Z'
      }
    });
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(falsyDeleteTimeDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        parentId: null,
        type: DatasetTypeEnum.dataset,
        name: 'Falsy DeleteTime KB',
        deleteTime: ''
      }
    });

    await expect(
      repo.listAuditDisplaysByIds({ teamId: 'not-a-valid-id', ids: [dirtyFolderId] })
    ).rejects.toThrow();
    const auditRows = await repo.listAuditDisplaysByIds({
      teamId,
      ids: [
        dirtyFolderId,
        corruptedApiDocId,
        bsonAvatarDocId,
        dirtyDisplayDocId,
        nonDateDeletedDocId,
        falsyDeleteTimeDocId
      ]
    });
    const auditById = new Map(auditRows.map((row) => [row._id, row]));
    expect(auditById.get(bsonAvatarDocId)).toEqual({
      _id: bsonAvatarDocId,
      name: 'BSON Avatar KB',
      avatar: objectIdAvatar.toHexString(),
      type: DatasetTypeEnum.dataset,
      deleteTime: null
    });
    expect(auditById.get(dirtyDisplayDocId)).toEqual({
      _id: dirtyDisplayDocId,
      name: undefined,
      avatar: undefined,
      type: undefined,
      deleteTime: null
    });
    expect(auditById.get(nonDateDeletedDocId)?.name).toBe('String DeleteTime KB');
    expect(auditById.get(nonDateDeletedDocId)?.deleteTime).toBeInstanceOf(Date);
    expect(auditById.get(falsyDeleteTimeDocId)).toEqual({
      _id: falsyDeleteTimeDocId,
      name: 'Falsy DeleteTime KB',
      avatar: undefined,
      type: DatasetTypeEnum.dataset,
      deleteTime: null
    });
    expect(auditRows.map((row) => row._id).sort()).toEqual(
      [
        dirtyFolderId,
        corruptedApiDocId,
        bsonAvatarDocId,
        dirtyDisplayDocId,
        nonDateDeletedDocId,
        falsyDeleteTimeDocId
      ].sort()
    );

    // 顶层 BSON ObjectId 头像与模型 ID 在完整读及窄读均按旧 convertObjectIds 规则归一为字符串
    const bsonAvatarLoaded = await repo.findById({ id: bsonAvatarDocId, teamId });
    expect(bsonAvatarLoaded?.avatar).toBe(objectIdAvatar.toHexString());
    expect(bsonAvatarLoaded?.vectorModelId).toBe(legacyModelOid);

    // 子树最小窄视图：id / deleteState 隔离无关脏 avatar 字段；deleteCleanup 归一化 ObjectId 头像，遇到真正损坏的必需字段 Fail-Fast 抛错
    const idSubtree = await repo.listSubtreeNodesByParent({
      teamId,
      parentId: dirtyFolderId,
      view: 'id'
    });
    expect(idSubtree.map((row) => row._id).sort()).toEqual(
      [bsonAvatarDocId, dirtyDisplayDocId].sort()
    );
    const stateSubtree = await repo.listSubtreeNodesByParent({
      teamId,
      parentId: dirtyFolderId,
      view: 'deleteState'
    });
    expect(stateSubtree.map((row) => row._id).sort()).toEqual(
      [bsonAvatarDocId, dirtyDisplayDocId].sort()
    );
    expect(await repo.findSubtreeNodeById({ id: bsonAvatarDocId, view: 'deleteCleanup' })).toEqual({
      _id: bsonAvatarDocId,
      teamId,
      avatar: objectIdAvatar.toHexString()
    });
    await expect(
      repo.listSubtreeNodesByParent({
        teamId,
        parentId: dirtyFolderId,
        view: 'deleteCleanup'
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);

    await expect(repo.findById({ id: corruptedApiDocId, teamId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    // updateVectorIndexState 按 matchedCount 判定活跃性：同毫秒幂等 building 返回 true，软删返回 false
    const fixedAt = new Date('2026-05-01T00:00:00.000Z');
    const vecDs = await repo.create({
      data: { teamId, tmbId, name: 'Vec Idempotent', type: DatasetTypeEnum.dataset }
    });
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId: vecDs._id,
        field: 'pgIndex',
        state: 'building',
        checkedAt: fixedAt
      })
    ).toBe(true);
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId: vecDs._id,
        field: 'pgIndex',
        state: 'building',
        checkedAt: fixedAt
      })
    ).toBe(true);
    await repo.markDeleted({ teamId, datasetIds: [vecDs._id] });
    expect(
      await repo.updateVectorIndexState({
        teamId,
        datasetId: vecDs._id,
        field: 'pgIndex',
        state: 'building',
        checkedAt: fixedAt
      })
    ).toBe(false);

    // count 交集语义与 excludeFolder + type=folder 空集语义
    expect(await repo.count({ teamId, type: DatasetTypeEnum.folder, excludeFolder: true })).toBe(0);
    expect(await repo.count({ teamId, teamIds: [createEntityId()] })).toBe(0);
  });

  it('supports transfer, soft-delete, hard-delete, chunked $in beyond CHUNK_SIZE, and transaction rollback', async () => {
    const teamId = createEntityId();
    const oldOwner = createEntityId();
    const newOwner = createEntityId();

    const ds1 = await repo.create({
      data: { teamId, tmbId: oldOwner, name: 'KB 1', type: DatasetTypeEnum.dataset }
    });
    const ds2 = await repo.create({
      data: { teamId, tmbId: oldOwner, name: 'KB 2', type: DatasetTypeEnum.dataset }
    });

    // 事务回滚不泄露写入
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.transferOwnerById({
            id: ds1._id,
            newOwnerTmbId: newOwner,
            inheritPermission: false,
            tx
          });
          const inside = await repo.findById({ id: ds1._id, teamId, tx });
          expect(inside?.tmbId).toBe(newOwner);
          expect(inside?.inheritPermission).toBe(false);
          throw new Error('force rollback');
        },
        { repos: [DatasetRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    expect((await repo.findById({ id: ds1._id, teamId }))?.tmbId).toBe(oldOwner);

    // 换主原子 CAS：团队或旧负责人不匹配时拒绝写入并返回 false
    expect(
      await repo.transferOwnerById({
        id: ds1._id,
        teamId: createEntityId(),
        fromTmbId: oldOwner,
        newOwnerTmbId: newOwner
      })
    ).toBe(false);
    expect(
      await repo.transferOwnerById({
        id: ds1._id,
        teamId,
        fromTmbId: createEntityId(),
        newOwnerTmbId: newOwner
      })
    ).toBe(false);
    expect((await repo.findById({ id: ds1._id, teamId }))?.tmbId).toBe(oldOwner);

    // 正常交接 + 软删 + 校验 + 硬删
    const transferItems = await repo.listTransferItemsByOwner({ teamId, tmbId: oldOwner });
    expect(transferItems).toHaveLength(2);
    expect(
      await repo.transferOwnerByIds({
        teamId,
        datasetIds: [ds1._id, ds2._id],
        fromTmbId: oldOwner,
        toTmbId: newOwner
      })
    ).toBe(2);

    expect(await repo.markDeleted({ teamId, datasetIds: [ds1._id] })).toBe(1);
    expect(await repo.listDeletedIdsByIds({ teamId, datasetIds: [ds1._id, ds2._id] })).toEqual([
      ds1._id
    ]);
    expect(await repo.deleteByIds({ teamId, datasetIds: [ds1._id] })).toBe(1);
    expect(await repo.findById({ id: ds1._id, teamId })).toBeNull();

    // 跨分片 $in 查询（MAX_MONGO_INSERT_CHUNK_SIZE + 1）覆盖收口后的批量读取与顶层 BSON ObjectId 模型/头像归一化
    const legacyChunkModelOid = new Types.ObjectId();
    const legacyChunkAvatarOid = new Types.ObjectId();
    const legacyChunkDocId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetCollectionName,
      row: {
        _id: new Types.ObjectId(legacyChunkDocId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(newOwner),
        parentId: null,
        type: DatasetTypeEnum.dataset,
        name: 'Chunked Legacy BSON KB',
        avatar: legacyChunkAvatarOid,
        vectorModelId: legacyChunkModelOid,
        vlmModelId: legacyChunkModelOid,
        deleteTime: null
      }
    });
    const oversizedIds = [
      ds2._id,
      ...Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE }, () => createEntityId()),
      legacyChunkDocId
    ];
    const chunkedHits = await repo.findActiveIdsByTeamAndIds({ teamId, ids: oversizedIds });
    expect(chunkedHits.sort()).toEqual([ds2._id, legacyChunkDocId].sort());

    const chunkedActive = await repo.listActiveByIds({ teamId, ids: oversizedIds });
    const chunkedLegacyActive = chunkedActive.find((row) => row._id === legacyChunkDocId);
    expect(chunkedLegacyActive).toMatchObject({
      _id: legacyChunkDocId,
      avatar: legacyChunkAvatarOid.toHexString(),
      vectorModelId: legacyChunkModelOid.toHexString(),
      vlmModelId: legacyChunkModelOid.toHexString()
    });

    const chunkedListItems = await repo.listActiveListItemsByIds({ teamId, ids: oversizedIds });
    expect(chunkedListItems.find((row) => row._id === legacyChunkDocId)).toMatchObject({
      _id: legacyChunkDocId,
      avatar: legacyChunkAvatarOid.toHexString(),
      vectorModelId: legacyChunkModelOid.toHexString()
    });

    const chunkedIndexRefs = await repo.listActiveIndexModelRefsByIds({
      teamId,
      datasetIds: oversizedIds
    });
    expect(chunkedIndexRefs.find((row) => row._id === legacyChunkDocId)).toEqual({
      _id: legacyChunkDocId,
      vectorModelId: legacyChunkModelOid.toHexString()
    });
  });

  it('exposes dataset deletion gate and deletion-mutex commit lock', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const active = await repo.create({
      data: { teamId, tmbId, name: 'Active Dataset', type: DatasetTypeEnum.dataset }
    });
    const deleted = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Deleted Dataset',
        type: DatasetTypeEnum.dataset,
        deleteTime: new Date()
      }
    });
    const scope = { teamId, datasetId: active._id };

    expect(await repo.findTrainingGate(scope)).toEqual({ active: true });
    expect(await repo.findTrainingGate({ teamId, datasetId: deleted._id })).toEqual({
      active: false
    });
    expect(await repo.findTrainingGate({ teamId: 'invalid', datasetId: active._id })).toBeNull();
    expect(await repo.lockForTrainingCommit(scope)).toBe(true);
    expect(await repo.lockForTrainingCommit({ teamId, datasetId: deleted._id })).toBe(false);
    expect(await repo.lockForTrainingCommit({ teamId, datasetId: 'invalid' })).toBe(false);
  });
});

describe('DatasetRepository MongoDB index, explain, legacy upgrade & Phase 1A hybrid verification', () => {
  it('registers datasetMongoCollection in coreMongoCollections and upgrades legacy 7 indexes in place without drift', async () => {
    expect(coreMongoCollections).toContain(datasetMongoCollection);

    const harness = await createMongoTestHarness({
      collections: [datasetMongoCollection]
    });
    try {
      const db = harness.client.connection.db!;
      await db
        .collection(DatasetCollectionName)
        .drop()
        .catch(() => undefined);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: datasetMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, createTime: 1 } },
          { key: { teamId: 1, updateTime: -1 } },
          { key: { teamId: 1, parentId: 1 } },
          {
            key: { teamId: 1, ancestorIds: 1 },
            options: { partialFilterExpression: { ancestorIds: { $exists: true } } }
          },
          { key: { type: 1 } },
          { key: { deleteTime: 1 } },
          { key: { tmbId: 1 } }
        ]
      });

      const repo = injectRepo(DatasetRepoToken);
      const model = harness.client.model(DatasetCollectionName);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const folder = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.folder,
          name: 'Explain Folder',
          ancestorIds: []
        }
      });
      await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.folder,
          parentId: folder._id,
          ancestorIds: [folder._id],
          name: 'Explain Child'
        }
      });
      const nonFolder = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Non-Folder Without Ancestors'
        }
      });
      // 非文件夹文档绝对不能写入 ancestorIds（保证不进入 ancestorIds 部分索引）
      const rawNonFolder = await db
        .collection(DatasetCollectionName)
        .findOne({ _id: new Types.ObjectId(nonFolder._id) });
      expect(
        rawNonFolder && Object.prototype.hasOwnProperty.call(rawNonFolder, 'ancestorIds')
      ).toBe(false);

      // 验证关键目录与列表查询命中声明的物理索引（IXSCAN，非 COLLSCAN）
      const claim = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.consumeWebsiteRebuild({ teamId, datasetId: nonFolder._id, updateTime: new Date() })
      });
      expect(claim.explain.hasStage('IXSCAN') || claim.explain.hasStage('EXPRESS_IXSCAN')).toBe(
        true
      );

      const tasks = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          const pending = [];
          for await (const row of repo.iteratePermissionTasks(600000)) pending.push(row);
          return pending;
        }
      });
      expect(tasks.explain.usesIndex('fg_dataset_permission_task')).toBe(true);

      const rebuilds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateRebuildTasks(600000))
      });
      expect(rebuilds.explain.usesIndex('fg_dataset_rebuild_task')).toBe(true);

      const explainAncestor = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listActiveDescendantFolderIdsByAncestor({ teamId, ancestorId: folder._id })
      });
      expect(explainAncestor.explain.hasCollscan).toBe(false);
      expect(explainAncestor.explain.usesIndex('teamId_1_ancestorIds_1')).toBe(true);

      const explainParent = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDirectTreeChildren({ teamId, parentIds: [folder._id] })
      });
      expect(explainParent.explain.hasCollscan).toBe(false);
      expect(explainParent.explain.usesIndex('teamId_1_parentId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx on first line', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(DatasetRepoToken).findById({ id: datasetId, teamId }),
        () => injectRepo(DatasetRepoToken).count({ teamId }),
        () => injectRepo(DatasetRepoToken).markDeleted({ teamId, datasetIds: [datasetId] })
      ],
      expectedMessagePattern: /OceanBase DatasetRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [datasetMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetRepoToken);
        const tmbId = createEntityId();
        const created = await runInTransaction(
          (tx) =>
            repo.create({
              data: { teamId, tmbId, name: 'Hybrid Dataset', type: DatasetTypeEnum.dataset },
              tx
            }),
          { repos: [DatasetRepoToken] }
        );
        expect(created.name).toBe('Hybrid Dataset');

        const scope = { teamId, datasetId: 'invalid' };
        await assertRejectsOceanBaseTx((tx) => repo.findRebuildTask({ ...scope, tx }));
        await assertRejectsOceanBaseTx((tx) => repo.lockForIndexWrite({ ...scope, tx }));
        await assertRejectsOceanBaseTx((tx) => repo.advanceRebuildTask({ ...scope, tx }));
        await assertRejectsOceanBaseTx((tx) => repo.findTrainingGate({ ...scope, tx }));
        await assertRejectsOceanBaseTx((tx) => repo.lockForTrainingCommit({ ...scope, tx }));
        await assertRejectsOceanBaseTx((tx) =>
          repo.advancePermissionTask({ teamId: 'invalid', datasetId: 'invalid', tx })
        );
        // 即使输入为空数组或非法 ID，首行 readOpts/txOpts 仍必须 fail-closed 拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((tx) =>
          repo.consumeWebsiteRebuild({ teamId, datasetId: 'invalid', updateTime: new Date(), tx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findById({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.existsActive({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listNamesByIds({ ids: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listAuditDisplaysByIds({ teamId: 'invalid', ids: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listDirectTreeChildren({ teamId: 'invalid', parentIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findSubtreeNodeById({ id: 'invalid', view: 'id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSubtreeNodesByParent({
            teamId: 'invalid',
            parentId: 'invalid',
            view: 'deleteCleanup',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findActivePageForList({
            teamId: 'invalid',
            access: { kind: 'all' },
            parentScope: { kind: 'any' },
            offset: 0,
            limit: 10,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.count({ teamId: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateConfigById({ id: 'invalid', data: {}, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.bulkUpdateFolderAncestorIds({ teamId: 'invalid', updates: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.markDeleted({ teamId: 'invalid', datasetIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByIds({ teamId: 'invalid', datasetIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx(async (obTx) => {
          for await (const _ of repo.iterateModelReferences({ teamId: 'invalid', tx: obTx })) {
            // unreachable
          }
        });
      }
    });
  }, 60_000);
});
