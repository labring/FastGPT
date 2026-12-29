import { sql, type Insertable } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChunkSettingModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { DbRuntime } from '@fastgpt/dal/db/runtime';
import { OceanBaseDatasetRepository } from '../../../../db/repos/dataset/oceanbase/repo';
import {
  DatasetRepoToken,
  DatasetTrainingCommitLockRepoToken
} from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertOceanBaseExplainEntries,
  captureAndExplainMongoQuery,
  inspectMongoExplainResult,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  DatasetCollectionName,
  datasetMongoCollection
} from '../../../../db/repos/dataset/mongo/schema';
import {
  DATASET_ANCESTOR_OCEANBASE_DDL,
  DATASET_OCEANBASE_DDL,
  DatasetAncestorTableName,
  DatasetTableName,
  type DatasetDatabase
} from '../../../../db/repos/dataset/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [datasetMongoCollection],
  oceanBaseTables: [DatasetTableName, DatasetAncestorTableName],
  oceanBaseDdls: [DATASET_OCEANBASE_DDL, DATASET_ANCESTOR_OCEANBASE_DDL]
});

const obBackends = backends.filter((b) => b.dialect === 'oceanbase');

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
    const tmbId = createEntityId();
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
      const datasetId = _id.toHexString();
      const scope = { teamId, datasetId };
      if (backend.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DatasetCollectionName,
          row: { _id, teamId: new Types.ObjectId(teamId), vectorModelId: stored }
        });
      } else {
        await ctx.insertRawRow({
          table: DatasetTableName,
          row: {
            _id: datasetId,
            team_id: teamId,
            tmb_id: tmbId,
            type: DatasetTypeEnum.dataset,
            name: 'rebuild-lock-legacy-model',
            vector_model_id:
              stored instanceof Types.ObjectId ? stored.toHexString() : String(stored),
            delete_time: null
          }
        });
      }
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
      const datasetId = _id.toHexString();
      const scope = { teamId, datasetId };
      if (backend.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DatasetCollectionName,
          row: {
            _id,
            teamId: new Types.ObjectId(teamId),
            deleteTime,
            rebuildTask: { ...next, updatedAt: 'invalid' }
          }
        });
      } else {
        await ctx.insertRawRow({
          table: DatasetTableName,
          row: {
            _id: datasetId,
            team_id: teamId,
            tmb_id: tmbId,
            type: DatasetTypeEnum.dataset,
            name: 'rebuild-lock-corrupt',
            delete_time: deleteTime,
            rebuild_task_json: JSON.stringify({ ...next, step: -1 }),
            rebuild_task_run_id: Buffer.from(next.runId, 'utf8'),
            rebuild_task_step: -1,
            rebuild_task_updated_at: null
          }
        });
      }
      if (deleteTime) {
        expect(await repo.findRebuildTask(scope)).toBeUndefined();
        expect(await repo.advanceRebuildTask({ ...scope, expected: next })).toBe(false);
        expect(await repo.lockForIndexWrite({ ...scope, vectorModelId })).toBe(false);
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
    // 任务进行中直接写开关必须被互斥拒绝，避免绕过任务状态机。
    expect(await repo.setCollectionPermissionEnabled({ datasetId, enabled: true })).toBe(false);
    expect((await repo.findById({ id: datasetId }))?.collectionPermissionTask).toEqual({
      enable: true
    });
    expect(await repo.findCollectionPermissionFlag(scope)).toEqual({
      _id: datasetId,
      collectionPermissionEnabled: false,
      collectionPermissionTask: { enable: true }
    });
    expect((await repo.iteratePermissionTasks(600000).next()).done).toBe(true);
    // 过期任务可被扫描并接管推进（验证服务端时间戳过滤）。
    const staleId = createEntityId();
    const staleAt = new Date(Date.now() - 20 * 60 * 1000);
    if (backend.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: DatasetCollectionName,
        row: {
          _id: new Types.ObjectId(staleId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(createEntityId()),
          type: DatasetTypeEnum.dataset,
          name: 'stale-switch',
          collectionPermissionEnabled: false,
          collectionPermissionTask: { ...task, updatedAt: staleAt },
          deleteTime: null
        }
      });
    } else {
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: staleId,
          team_id: teamId,
          tmb_id: createEntityId(),
          type: DatasetTypeEnum.dataset,
          name: 'stale-switch',
          collection_permission_enabled: 0,
          collection_permission_task_enable: 1,
          collection_permission_task_run_id: Buffer.from(task.progress.runId, 'utf8'),
          collection_permission_task_step: task.progress.step,
          collection_permission_task_json: JSON.stringify(task),
          collection_permission_task_updated_at: staleAt,
          delete_time: null
        }
      });
    }
    const staleRows = await Array.fromAsync(repo.iteratePermissionTasks(600000));
    expect(staleRows.map((row) => row._id)).toEqual([staleId]);
    expect(staleRows[0]?.collectionPermissionTask).toEqual(task);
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
    // 任务完成后直接写开关恢复生效。
    expect(await repo.setCollectionPermissionEnabled({ datasetId, enabled: false })).toBe(true);
    expect(await repo.findCollectionPermissionFlag(scope)).toEqual({
      _id: datasetId,
      collectionPermissionEnabled: false
    });
    // 即使输入非法 ID，首行会话校验仍必须 fail-closed 拒绝外方言事务。
    const foreignTx = createManagedDbSession({
      dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    await expect(
      repo.advancePermissionTask({ teamId: 'invalid', datasetId: 'invalid', tx: foreignTx })
    ).rejects.toThrow(DbConfigurationError);
    await repo.markDeleted({ teamId, datasetIds: [datasetId], deleteTime: new Date() });
    expect(await repo.advancePermissionTask({ ...scope, next: task })).toBe(false);
  });

  it('权限任务与重建任务列支持 >512 字节 runId 和超出 32 位 step 且逐字节比较', async () => {
    const teamId = createEntityId();
    const { _id: datasetId } = await repo.create({
      data: { teamId, tmbId: createEntityId(), name: 'task-column-capacity' }
    });
    const scope = { teamId, datasetId };
    const longRunId = 'r'.repeat(512) + 'z';
    expect(Buffer.byteLength(longRunId, 'utf8')).toBe(513);
    const bigStep = 2147483648;

    const permissionTask = {
      enable: true,
      progress: { runId: longRunId, step: bigStep, building: true, source: 'snapshot' }
    };
    expect(await repo.advancePermissionTask({ ...scope, next: permissionTask })).toBe(true);
    expect(
      await repo.advancePermissionTask({
        ...scope,
        expected: {
          ...permissionTask,
          progress: { ...permissionTask.progress, runId: 'r'.repeat(512) + 'y' }
        },
        next: undefined
      })
    ).toBe(false);
    // 同长度仅末尾空格不同也必须按字节精确比较，不能受 utf8mb4_bin PAD SPACE 影响。
    expect(
      await repo.advancePermissionTask({
        ...scope,
        expected: {
          ...permissionTask,
          progress: { ...permissionTask.progress, runId: 'r'.repeat(512) + ' ' }
        },
        next: undefined
      })
    ).toBe(false);
    expect(
      await repo.advancePermissionTask({
        ...scope,
        expected: {
          ...permissionTask,
          progress: { ...permissionTask.progress, step: bigStep - 1 }
        },
        next: undefined
      })
    ).toBe(false);
    const nextPermissionTask = {
      ...permissionTask,
      progress: { ...permissionTask.progress, step: bigStep + 1 }
    };
    expect(
      await repo.advancePermissionTask({
        ...scope,
        expected: permissionTask,
        next: nextPermissionTask
      })
    ).toBe(true);
    expect(
      await repo.advancePermissionTask({ ...scope, expected: nextPermissionTask, next: undefined })
    ).toBe(true);
    expect((await repo.findById({ id: datasetId }))?.collectionPermissionTask).toBeUndefined();
    expect((await repo.findCollectionPermissionFlag(scope))?.collectionPermissionEnabled).toBe(
      true
    );

    const rebuildTask = {
      kind: 'embedding' as const,
      runId: longRunId,
      step: bigStep,
      affectedDataCount: 0,
      vectorModelId: createEntityId(),
      tmbId: createEntityId(),
      disableImageIndex: false
    };
    expect(await repo.advanceRebuildTask({ ...scope, next: rebuildTask })).toBe(true);
    expect(await repo.findRebuildTask(scope)).toEqual({
      ...rebuildTask,
      updatedAt: expect.any(Date)
    });
    expect(
      await repo.advanceRebuildTask({
        ...scope,
        expected: { ...rebuildTask, runId: `${longRunId}x` },
        next: { ...rebuildTask, step: bigStep + 1 }
      })
    ).toBe(false);
    expect(
      await repo.advanceRebuildTask({
        ...scope,
        expected: { ...rebuildTask, runId: 'r'.repeat(512) + ' ' },
        next: { ...rebuildTask, step: bigStep + 1 }
      })
    ).toBe(false);
    expect(
      await repo.advanceRebuildTask({
        ...scope,
        expected: { ...rebuildTask, step: bigStep - 1 },
        next: { ...rebuildTask, step: bigStep + 1 }
      })
    ).toBe(false);
    const nextRebuildTask = { ...rebuildTask, step: bigStep + 1 };
    expect(
      await repo.advanceRebuildTask({ ...scope, expected: rebuildTask, next: nextRebuildTask })
    ).toBe(true);
    expect(await repo.findRebuildTask(scope)).toEqual({
      ...nextRebuildTask,
      updatedAt: expect.any(Date)
    });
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
        audioModelId: 'audio-1',
        videoModelId: 'video-1',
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
    if (backend.dialect === 'mongo') {
      expect(created.audioModelId).toBe('audio-1');
      expect(created.videoModelId).toBe('video-1');
    }
    expect(created.apiDatasetServer).toEqual({
      apiServer: {
        baseUrl: 'https://example.com/api',
        authorization: 'secret-token-value',
        basePath: '/root'
      },
      permissionSync: true
    });

    // 局部更新 apiDatasetServerPatch 必须保留未提交的兄弟敏感凭据字段，并支持 clearVlmModel/clearAudioModel/clearVideoModel 清除模型槽位
    const updated = await repo.updateConfigById({
      id: presetId,
      data: {
        name: 'API Docs Updated',
        clearVlmModel: true,
        clearAudioModel: true,
        clearVideoModel: true,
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
    expect(afterUpdate?.audioModelId).toBeUndefined();
    expect(afterUpdate?.videoModelId).toBeUndefined();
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
      ...(backend.dialect === 'mongo' ? { type: DatasetTypeEnum.apiDataset } : {}),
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
    const tmbId = createEntityId();
    const updateTime = new Date();
    const scope = { teamId, updateTime };
    const insertWebsite = async (fields: {
      websiteRebuildPending?: boolean;
      deleteTime?: Date;
      type?: DatasetTypeEnum;
    }) => {
      const id = createEntityId();
      if (backend.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DatasetCollectionName,
          row: {
            _id: new Types.ObjectId(id),
            teamId: new Types.ObjectId(teamId),
            updateTime,
            type: DatasetTypeEnum.websiteDataset,
            ...fields
          }
        });
      } else {
        await ctx.insertRawRow({
          table: DatasetTableName,
          row: {
            _id: id,
            team_id: teamId,
            tmb_id: tmbId,
            name: 'website-claim',
            update_time: updateTime,
            type: fields.type ?? DatasetTypeEnum.websiteDataset,
            website_rebuild_pending: fields.websiteRebuildPending ? 1 : null,
            delete_time: fields.deleteTime ?? null
          }
        });
      }
      return id;
    };

    for (const fields of [
      {},
      { websiteRebuildPending: true, deleteTime: new Date() },
      { websiteRebuildPending: true, type: DatasetTypeEnum.dataset }
    ]) {
      const id = await insertWebsite(fields);
      expect(await repo.consumeWebsiteRebuild({ ...scope, datasetId: id })).toBe(false);
    }

    const validId = await insertWebsite({ websiteRebuildPending: true });
    const claim = { ...scope, datasetId: validId };
    await expect(
      repo.consumeWebsiteRebuild({ ...claim, datasetId: 'invalid' })
    ).rejects.toMatchObject({
      name: backend.dialect === 'mongo' ? 'BSONError' : 'ZodError'
    });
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

    // offset + limit 超出安全整数范围时仅计数并返回空页，避免 INT64/精度溢出
    const farPage = await repo.findActivePageForList({
      teamId,
      access: { kind: 'all' },
      parentScope: { kind: 'any' },
      offset: Number.MAX_SAFE_INTEGER,
      limit: 10
    });
    expect(farPage).toEqual({ total: 3, list: [] });

    // 管理员分页不含软删除过滤，包含已软删除记录
    const adminPage = await repo.findAdminPage({
      teamId,
      offset: 0,
      limit: 10,
      useReadReplica: true
    });
    expect(adminPage.total).toBe(4);
    expect(adminPage.list.map((row) => row._id)).toContain(deletedDs._id);
    const farAdminPage = await repo.findAdminPage({
      teamId,
      offset: Number.MAX_SAFE_INTEGER,
      limit: 10,
      useReadReplica: true
    });
    expect(farAdminPage).toEqual({ total: 4, list: [] });

    // count 不隐式加 deleteTime: null（与历史 teamLimit / residualCheck / getDatasetStats 1:1）
    expect(await repo.count({ teamId })).toBe(4);
    expect(await repo.count({ teamId, excludeFolder: true })).toBe(3);
    expect(await repo.count({ teamId, excludeFolder: true, activeOnly: true })).toBe(2);
    expect(await repo.count({ teamId, type: DatasetTypeEnum.folder })).toBe(1);
    expect(await repo.count({ teamIds: [teamId, createEntityId()] })).toBe(4);
    expect(await repo.count({ type: DatasetTypeEnum.apiDataset, useReadReplica: true })).toBe(1);
    expect(apiDs._id).toBeTruthy();
  });

  it('supports string model references (case-insensitive), CAS updates, embedding switch, and vectorData CAS', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const agentId = createEntityId();
    const vlmUpper = createEntityId().toUpperCase();
    const audioUpper = createEntityId().toUpperCase();
    const videoUpper = createEntityId().toUpperCase();
    const vectorId = createEntityId();
    const nextAgentId = createEntityId();
    const nextAudioId = createEntityId();
    const nextVideoId = createEntityId();

    const created = await repo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        name: 'Model Ref Dataset',
        vectorModelId: vectorId,
        vectorModel: 'legacy-vec',
        agentModelId: agentId,
        vlmModelId: vlmUpper,
        vlmModel: 'legacy-vlm',
        audioModelId: audioUpper,
        videoModelId: videoUpper
      }
    });
    const datasetId = created._id;

    const full = await repo.findById({ id: datasetId, teamId, activeOnly: true });
    expect(full?.vectorModelId).toBe(vectorId);
    expect(full?.agentModelId).toBe(agentId);
    expect(full?.vlmModelId).toBe(vlmUpper);
    if (backend.dialect === 'mongo') {
      expect(full?.audioModelId).toBe(audioUpper);
      expect(full?.videoModelId).toBe(videoUpper);
    }

    const batchSwitchRow = await repo.findActiveForEmbeddingSwitch({
      teamId,
      datasetId,
      excludeFolder: true,
      includeLegacyModelNames: false
    });
    expect(batchSwitchRow?.vectorModel).toBeUndefined();
    expect(batchSwitchRow?.vlmModel).toBeUndefined();
    expect(batchSwitchRow?.vectorModelId).toBe(vectorId);
    if (backend.dialect === 'mongo') {
      expect(batchSwitchRow?.audioModelId).toBe(audioUpper);
      expect(batchSwitchRow?.videoModelId).toBe(videoUpper);
    }

    const refsByUpper: string[] = [];
    for await (const row of repo.iterateModelReferences({
      teamId,
      modelIds: [vlmUpper.toLowerCase()]
    })) {
      refsByUpper.push(row._id);
      expect(row.agentModelIdCas).toEqual({ kind: 'string', value: agentId });
      expect(row.vlmModelIdCas).toEqual({ kind: 'string', value: vlmUpper });
      if (backend.dialect === 'mongo') {
        expect(row.audioModelIdCas).toEqual({ kind: 'string', value: audioUpper });
        expect(row.videoModelIdCas).toEqual({ kind: 'string', value: videoUpper });
      }
    }
    expect(refsByUpper).toEqual([datasetId]);

    if (backend.dialect === 'mongo') {
      const refsByAudioLower = await Array.fromAsync(
        repo.iterateModelReferences({
          teamId,
          modelIds: [audioUpper.toLowerCase()]
        })
      );
      expect(refsByAudioLower.map((row) => row._id)).toEqual([datasetId]);
      const refsByVideoLower = await Array.fromAsync(
        repo.iterateModelReplacementRows({
          teamId,
          modelIds: [videoUpper.toLowerCase()]
        })
      );
      expect(refsByVideoLower.map((row) => row._id)).toEqual([datasetId]);
    }

    const replacementRow = await repo.findModelReplacementRow({ teamId, datasetId });
    expect(replacementRow).not.toBeNull();
    if (backend.dialect === 'mongo') {
      expect(replacementRow?.audioModelId).toBe(audioUpper);
      expect(replacementRow?.videoModelId).toBe(videoUpper);
    }

    // 错误的 CAS 类型（entityId 冒充 string 或 audio/video 槽位不匹配）必须拒绝更新
    expect(
      await repo.updateLanguageModelReferences({
        teamId,
        datasetId,
        expected: {
          agentModelId: { kind: 'entityId', value: agentId },
          vlmModelId: replacementRow!.vlmModelIdCas,
          audioModelId: replacementRow!.audioModelIdCas,
          videoModelId: replacementRow!.videoModelIdCas
        },
        next: { agentModelId: nextAgentId }
      })
    ).toBe(false);
    if (backend.dialect === 'mongo') {
      expect(
        await repo.updateLanguageModelReferences({
          teamId,
          datasetId,
          expected: {
            agentModelId: replacementRow!.agentModelIdCas,
            vlmModelId: replacementRow!.vlmModelIdCas,
            audioModelId: { kind: 'missing' },
            videoModelId: replacementRow!.videoModelIdCas
          },
          next: { audioModelId: nextAudioId }
        })
      ).toBe(false);
    }

    // 精确匹配 CAS 类型时成功写回模型 ID
    expect(
      await repo.updateLanguageModelReferences({
        teamId,
        datasetId,
        expected: {
          agentModelId: replacementRow!.agentModelIdCas,
          vlmModelId: replacementRow!.vlmModelIdCas,
          audioModelId: replacementRow!.audioModelIdCas,
          videoModelId: replacementRow!.videoModelIdCas
        },
        next: {
          agentModelId: nextAgentId,
          ...(backend.dialect === 'mongo'
            ? { audioModelId: nextAudioId, videoModelId: nextVideoId }
            : {})
        }
      })
    ).toBe(true);
    const afterSwap = await repo.findById({ id: datasetId, teamId, activeOnly: true });
    expect(afterSwap?.agentModelId).toBe(nextAgentId);
    if (backend.dialect === 'mongo') {
      expect(afterSwap?.audioModelId).toBe(nextAudioId);
      expect(afterSwap?.videoModelId).toBe(nextVideoId);
    }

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

    // 跨分片 $in 查询（MAX_MONGO_INSERT_CHUNK_SIZE + 1）
    const chunkModelId = createEntityId();
    const chunkAvatar = createEntityId();
    const chunkDocId = createEntityId();
    if (backend.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: DatasetCollectionName,
        row: {
          _id: new Types.ObjectId(chunkDocId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(newOwner),
          parentId: null,
          type: DatasetTypeEnum.dataset,
          name: 'Chunked Legacy BSON KB',
          avatar: new Types.ObjectId(chunkAvatar),
          vectorModelId: new Types.ObjectId(chunkModelId),
          vlmModelId: new Types.ObjectId(chunkModelId),
          deleteTime: null
        }
      });
    } else {
      await repo.create({
        data: {
          _id: chunkDocId,
          teamId,
          tmbId: newOwner,
          parentId: null,
          type: DatasetTypeEnum.dataset,
          name: 'Chunked KB',
          avatar: chunkAvatar,
          vectorModelId: chunkModelId,
          vlmModelId: chunkModelId
        }
      });
    }
    const oversizedIds = [
      ds2._id,
      ...Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE }, () => createEntityId()),
      chunkDocId
    ];
    const chunkedHits = await repo.findActiveIdsByTeamAndIds({ teamId, ids: oversizedIds });
    expect(chunkedHits.sort()).toEqual([ds2._id, chunkDocId].sort());

    const chunkedActive = await repo.listActiveByIds({ teamId, ids: oversizedIds });
    expect(chunkedActive.find((row) => row._id === chunkDocId)).toMatchObject({
      _id: chunkDocId,
      avatar: chunkAvatar,
      vectorModelId: chunkModelId,
      vlmModelId: chunkModelId
    });

    const chunkedListItems = await repo.listActiveListItemsByIds({ teamId, ids: oversizedIds });
    expect(chunkedListItems.find((row) => row._id === chunkDocId)).toMatchObject({
      _id: chunkDocId,
      avatar: chunkAvatar,
      vectorModelId: chunkModelId
    });

    const chunkedIndexRefs = await repo.listActiveIndexModelRefsByIds({
      teamId,
      datasetIds: oversizedIds
    });
    expect(chunkedIndexRefs.find((row) => row._id === chunkDocId)).toEqual({
      _id: chunkDocId,
      ...(backend.dialect === 'mongo' ? { type: DatasetTypeEnum.dataset } : {}),
      vectorModelId: chunkModelId
    });
  });

  it('preserves exact backslash and trailing-space semantics for model lookups across engines', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const slashModelId = 'model\\slash';
    const plainModelId = 'Plain';

    const slashDs = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Slash Model DS',
        agentModelId: slashModelId,
        modelIssues: [{ modelId: slashModelId, slot: 'agent', status: 'invalid' }]
      }
    });
    const plainDs = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Plain Model DS',
        vectorModelId: plainModelId,
        modelIssues: [{ modelId: plainModelId, slot: 'embedding', status: 'invalid' }]
      }
    });
    const emptyModelDs = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Empty Model DS',
        agentModelId: ''
      }
    });
    const spaceModelDs = await repo.create({
      data: {
        teamId,
        tmbId,
        name: 'Space Model DS',
        agentModelId: ' '
      }
    });

    const refsSlash = await Array.fromAsync(
      repo.iterateModelReferences({ teamId, modelIds: [slashModelId] })
    );
    const refsPlain = await Array.fromAsync(
      repo.iterateModelReferences({ teamId, modelIds: ['plain'] })
    );
    const refsPlainSpace = await Array.fromAsync(
      repo.iterateModelReferences({ teamId, modelIds: ['plain '] })
    );
    // 空字符串与非空值混合查询时，SeekDB `IN (X'', ...)` 会漏匹配空字节串，必须命中 emptyModelDs 与 plainDs，且不误匹配纯空格。
    const refsEmptyMixed = await Array.fromAsync(
      repo.iterateModelReferences({ teamId, modelIds: ['', 'plain'] })
    );
    expect(refsSlash.map((r) => r._id)).toEqual([slashDs._id]);
    expect(refsPlain.map((r) => r._id)).toEqual([plainDs._id]);
    expect(refsPlainSpace).toEqual([]);
    expect(refsEmptyMixed.map((r) => r._id).sort()).toEqual([emptyModelDs._id, plainDs._id].sort());
    expect(refsEmptyMixed.map((r) => r._id)).not.toContain(spaceModelDs._id);

    const replSlash = await Array.fromAsync(
      repo.iterateModelReplacementRows({ teamId, modelIds: [slashModelId] })
    );
    const replPlain = await Array.fromAsync(
      repo.iterateModelReplacementRows({ teamId, modelIds: ['plain'] })
    );
    const replPlainSpace = await Array.fromAsync(
      repo.iterateModelReplacementRows({ teamId, modelIds: ['plain '] })
    );
    const replEmptyMixed = await Array.fromAsync(
      repo.iterateModelReplacementRows({ teamId, modelIds: ['', 'plain'] })
    );
    expect(replSlash.map((r) => r._id)).toEqual([slashDs._id]);
    expect(replPlain.map((r) => r._id)).toEqual([plainDs._id]);
    expect(replPlainSpace).toEqual([]);
    expect(replEmptyMixed.map((r) => r._id).sort()).toEqual([emptyModelDs._id, plainDs._id].sort());

    const scanAllSlash = await repo.findModelIssueScanPage({
      teamId,
      modelIds: [slashModelId],
      existingOnly: false,
      limit: 10
    });
    const scanAllPlain = await repo.findModelIssueScanPage({
      teamId,
      modelIds: ['plain'],
      existingOnly: false,
      limit: 10
    });
    const scanAllPlainSpace = await repo.findModelIssueScanPage({
      teamId,
      modelIds: ['plain '],
      existingOnly: false,
      limit: 10
    });
    const scanAllEmptyMixed = await repo.findModelIssueScanPage({
      teamId,
      modelIds: ['', 'plain'],
      existingOnly: false,
      limit: 10
    });
    expect(scanAllSlash.map((r) => r._id)).toEqual([slashDs._id]);
    expect(scanAllPlain.map((r) => r._id)).toEqual([plainDs._id]);
    expect(scanAllPlainSpace).toEqual([]);
    expect(scanAllEmptyMixed.map((r) => r._id).sort()).toEqual(
      [emptyModelDs._id, plainDs._id].sort()
    );

    const scanExistingSlash = await repo.findModelIssueScanPage({
      teamId,
      modelIds: [slashModelId],
      existingOnly: true,
      limit: 10
    });
    const scanExistingPlain = await repo.findModelIssueScanPage({
      teamId,
      modelIds: [plainModelId],
      existingOnly: true,
      limit: 10
    });
    const scanExistingPlainSpace = await repo.findModelIssueScanPage({
      teamId,
      modelIds: ['Plain '],
      existingOnly: true,
      limit: 10
    });
    expect(scanExistingSlash.map((r) => r._id)).toEqual([slashDs._id]);
    expect(scanExistingPlain.map((r) => r._id)).toEqual([plainDs._id]);
    expect(scanExistingPlainSpace).toEqual([]);
  });
});

describe('DatasetRepository Mongo-only legacy BSON, dirty records & index upgrade', () => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetRepository;
  const mongoBackend = createContractBackends({ mongoCollections: [datasetMongoCollection] })[0]!;

  beforeAll(async () => {
    ctx = await mongoBackend.setup();
    repo = injectRepo(DatasetRepoToken);
  }, 60_000);

  afterAll(async () => {
    await mongoBackend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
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
      type: DatasetTypeEnum.dataset,
      vectorModelId: legacyChunkModelOid.toHexString()
    });
  });

  it('registers datasetMongoCollection in coreMongoCollections and upgrades legacy 7 indexes in place without drift', async () => {
    expect(coreMongoCollections).toContain(datasetMongoCollection);

    const harness = await createMongoTestHarness({ collections: [datasetMongoCollection] });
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

      // 第三方只读知识库：验证 countActiveByExternalPluginIds 语义与 fg_datasets_external_plugin_id 部分索引命中
      const extActive = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.externalDataset,
          name: 'External Dify Active',
          externalDatasetConfig: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'remote-1',
            remoteDatasetName: 'Dify Docs',
            secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: { secret: 'enc-1' } }
          }
        }
      });
      const extDeleted = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.externalDataset,
          name: 'External Dify Deleted',
          externalDatasetConfig: {
            pluginId: 'dify',
            source: 'system',
            remoteDatasetId: 'remote-2'
          }
        }
      });
      await repo.markDeleted({ teamId, datasetIds: [extDeleted._id] });

      const countActiveByExternalPluginIds = repo.countActiveByExternalPluginIds!;
      expect(await countActiveByExternalPluginIds({ pluginIds: [] })).toEqual(new Map());
      // 另一个团队含多个引用，确保聚合跨团队计数，且插件索引比只按 type 筛选更有选择性。
      const otherTeam = new Types.ObjectId();
      await model.collection.insertMany(
        Array.from({ length: 40 }, (_, index) => ({
          teamId: otherTeam,
          type: DatasetTypeEnum.externalDataset,
          externalDatasetConfig: { pluginId: index < 2 ? 'maxkb' : 'another' }
        }))
      );
      const aggSpy = vi.spyOn(model, 'aggregate');
      try {
        const counts = await countActiveByExternalPluginIds({
          pluginIds: ['dify', 'maxkb', 'ragflow', 'dify', '']
        });
        expect(counts).toEqual(
          new Map([
            ['dify', 1],
            ['maxkb', 2]
          ])
        );
        expect(aggSpy).toHaveBeenCalledOnce();
        expect(await countActiveByExternalPluginIds({ pluginIds: ['dify'] })).toEqual(
          new Map([['dify', 1]])
        );
        expect(aggSpy).toHaveBeenCalledTimes(2);
        for (const [pipeline] of aggSpy.mock.calls.slice()) {
          const plan = inspectMongoExplainResult(
            await model.aggregate(pipeline).explain('executionStats')
          );
          expect(plan.hasCollscan).toBe(false);
          expect(plan.usesIndex('fg_datasets_external_plugin_id')).toBe(true);
        }

        aggSpy.mockClear();
        const acrossBatches = await countActiveByExternalPluginIds({
          pluginIds: [
            'dify',
            ...Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE - 1 }, (_, i) => `missing-${i}`),
            'maxkb'
          ]
        });
        expect(acrossBatches).toEqual(counts);
        expect(aggSpy).toHaveBeenCalledTimes(2);
      } finally {
        aggSpy.mockRestore();
        await model.collection.deleteMany({ teamId: otherTeam });
      }
      const foundExt = await repo.findById({ id: extActive._id, teamId });
      expect(foundExt?.externalDatasetConfig?.pluginId).toBe('dify');
      expect(foundExt?.externalDatasetConfig?.remoteDatasetId).toBe('remote-1');
      expect((await repo.findActiveDetailRefById({ id: extActive._id, teamId }))?.type).toBe(
        DatasetTypeEnum.externalDataset
      );
      expect(
        (await repo.findActiveSearchTargetById({ datasetId: extActive._id, teamId }))
          ?.externalDatasetConfig?.remoteDatasetId
      ).toBe('remote-1');
      expect(
        await repo.listActiveIndexModelRefsByIds({ teamId, datasetIds: [extActive._id] })
      ).toEqual([{ _id: extActive._id, type: DatasetTypeEnum.externalDataset }]);
      const listPage = await repo.findActivePageForList({
        teamId,
        access: { kind: 'all' },
        parentScope: { kind: 'any' },
        offset: 0,
        limit: 10
      });
      expect(
        listPage.list.find((item) => item._id === extActive._id)?.externalDatasetConfig
      ).toEqual({ pluginId: 'dify' });
      expect(
        (await repo.lockPermissionUpdateState({ teamId, datasetId: extActive._id }))
          ?.externalDatasetConfig?.remoteDatasetId
      ).toBe('remote-1');

      const foreignTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      }).session;
      await expect(
        countActiveByExternalPluginIds({ pluginIds: [], tx: foreignTx })
      ).rejects.toThrow(DbConfigurationError);

      expect(
        await repo.updateConfigById({
          id: extActive._id,
          data: {
            externalDatasetConfig: {
              pluginId: 'ragflow',
              source: 'system',
              remoteDatasetId: 'remote-rf-1',
              remoteDatasetName: 'RAGFlow Docs',
              secrets: { baseUrl: 'https://ragflow.example.com', apiKey: { secret: 'enc-2' } }
            }
          }
        })
      ).toBe(true);
      expect(await countActiveByExternalPluginIds({ pluginIds: ['dify', 'ragflow'] })).toEqual(
        new Map([['ragflow', 1]])
      );

      // DAL I1 读兼容回归：窄引用视图对未知/缺省/null type 降级为 undefined，不阻断已有知识库读取
      const nativeRefTarget = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Native Ref Live',
          vectorModel: 'text-embedding-v1'
        }
      });
      const legacyUnknownId = createEntityId();
      const missingTypeId = createEntityId();
      const nullTypeId = createEntityId();
      await model.collection.insertMany([
        {
          _id: new Types.ObjectId(legacyUnknownId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          type: 'legacy-unknown',
          name: 'Legacy Unknown Live',
          vectorModel: 'text-embedding-legacy',
          deleteTime: null
        },
        {
          _id: new Types.ObjectId(missingTypeId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          name: 'Missing Type Live',
          vectorModel: 'text-embedding-missing',
          deleteTime: null
        },
        {
          _id: new Types.ObjectId(nullTypeId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          type: null,
          name: 'Null Type Live',
          vectorModel: 'text-embedding-null',
          deleteTime: null
        }
      ]);

      expect(await repo.findActiveDetailRefById({ id: nativeRefTarget._id, teamId })).toEqual({
        _id: nativeRefTarget._id,
        name: 'Native Ref Live',
        vectorModel: 'text-embedding-v1',
        type: DatasetTypeEnum.dataset
      });
      expect(await repo.findActiveDetailRefById({ id: extActive._id, teamId })).toMatchObject({
        _id: extActive._id,
        name: 'External Dify Active',
        type: DatasetTypeEnum.externalDataset
      });
      expect(await repo.findActiveDetailRefById({ id: legacyUnknownId, teamId })).toEqual({
        _id: legacyUnknownId,
        name: 'Legacy Unknown Live',
        vectorModel: 'text-embedding-legacy'
      });
      expect(await repo.findActiveDetailRefById({ id: missingTypeId, teamId })).toEqual({
        _id: missingTypeId,
        name: 'Missing Type Live',
        vectorModel: 'text-embedding-missing'
      });
      expect(await repo.findActiveDetailRefById({ id: nullTypeId, teamId })).toEqual({
        _id: nullTypeId,
        name: 'Null Type Live',
        vectorModel: 'text-embedding-null'
      });

      const narrowModelRefs = await repo.listActiveIndexModelRefsByIds({
        teamId,
        datasetIds: [nativeRefTarget._id, extActive._id, legacyUnknownId, missingTypeId, nullTypeId]
      });
      expect(narrowModelRefs).toHaveLength(5);
      expect(narrowModelRefs).toEqual(
        expect.arrayContaining([
          {
            _id: nativeRefTarget._id,
            vectorModel: 'text-embedding-v1',
            type: DatasetTypeEnum.dataset
          },
          {
            _id: extActive._id,
            type: DatasetTypeEnum.externalDataset
          },
          {
            _id: legacyUnknownId,
            vectorModel: 'text-embedding-legacy'
          },
          {
            _id: missingTypeId,
            vectorModel: 'text-embedding-missing'
          },
          {
            _id: nullTypeId,
            vectorModel: 'text-embedding-null'
          }
        ])
      );
    } finally {
      await harness.close();
    }
  }, 60_000);
});

describe.each(obBackends)(
  'DatasetRepository OceanBase SeekDB verification ($name)',
  (obBackend) => {
    let ctx!: ContractBackendContext;
    let repo!: DatasetRepository;

    beforeAll(async () => {
      ctx = await obBackend.setup();
      repo = injectRepo(DatasetRepoToken);
    }, 60_000);

    afterAll(async () => {
      await obBackend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('supports OceanBase SeekDB EXPLAIN index plans, ancestor closure table, LIKE escape, MEDIUMTEXT, modelIssues JSON_OVERLAPS, param chunking, and foreign-tx guard', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const rootFolder = await repo.create({
        data: {
          teamId,
          tmbId,
          name: 'OB Root!_%\\Folder',
          intro: 'prefix_with!percent%and\\slash',
          type: DatasetTypeEnum.folder,
          ancestorIds: []
        }
      });
      const childFolder = await repo.create({
        data: {
          teamId,
          tmbId,
          parentId: rootFolder._id,
          name: 'OB Child Folder',
          type: DatasetTypeEnum.folder,
          ancestorIds: [rootFolder._id]
        }
      });
      const longIntro = '中'.repeat(25_000);
      const kb = await repo.create({
        data: {
          teamId,
          tmbId,
          parentId: childFolder._id,
          name: 'OB Leaf KB',
          intro: longIntro,
          type: DatasetTypeEnum.dataset,
          vectorModelId: 'VecModel-Case',
          agentModelId: 'AgentModel-1',
          modelIssues: [
            {
              slot: 'agent',
              modelId: 'AgentModel-1',
              status: 'invalid'
            }
          ]
        }
      });

      // 1. MEDIUMTEXT 容量 > 64KB 完整往返
      expect((await repo.findById({ id: kb._id, teamId }))?.intro).toBe(longIntro);

      // 2. LIKE 非反斜杠 ESCAPE '!'（Case A1）
      const hitSpecial = await repo.findActivePageForList({
        teamId,
        access: { kind: 'all' },
        parentScope: { kind: 'any' },
        searchKey: 'Root!_%\\Folder',
        offset: 0,
        limit: 10
      });
      expect(hitSpecial.list.map((item) => item._id)).toEqual([rootFolder._id]);

      const missWildcard = await repo.findActivePageForList({
        teamId,
        access: { kind: 'all' },
        parentScope: { kind: 'any' },
        searchKey: 'Root_X_',
        offset: 0,
        limit: 10
      });
      expect(missWildcard.list).toEqual([]);

      // 3. dataset_ancestors 闭包表反查与移动后同步更新
      expect(
        await repo.listActiveDescendantFolderIdsByAncestor({ teamId, ancestorId: rootFolder._id })
      ).toEqual([childFolder._id]);

      // 4. modelIssues JSON_OVERLAPS 与 CAS 更新
      const issueScan = await repo.findModelIssueScanPage({
        teamId,
        modelIds: ['AgentModel-1'],
        existingOnly: true,
        limit: 10
      });
      expect(issueScan.map((row) => row._id)).toEqual([kb._id]);

      await repo.updateModelIssuesIfCurrent({
        expected: issueScan[0]!,
        handledModelIds: ['AgentModel-1'],
        issues: [],
        existingOnly: true
      });
      expect(
        await repo.findModelIssueScanPage({
          teamId,
          modelIds: ['AgentModel-1'],
          existingOnly: true,
          limit: 10
        })
      ).toEqual([]);

      // 5. 大规模 modelIds 参数预算分片（> 1,500 params；单列 estimateParams=1 需 >1500 项才触发多片归并）
      const manyModelIds = [
        ...Array.from({ length: 1501 }, (_, i) => `NoiseModel-${i}`),
        'vecmodel-case'
      ];
      const scanMany = await repo.findModelIssueScanPage({
        teamId,
        modelIds: manyModelIds,
        existingOnly: false,
        limit: 10
      });
      expect(scanMany.map((row) => row._id)).toEqual([kb._id]);

      // 5b. 写入计划依赖的有效知识库样本（保留有效样本，不再保留已移除的生成列样本）
      const permTrueId = createEntityId();
      const permDeletedId = createEntityId();
      const permAutoSyncId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: permTrueId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.apiDataset,
          name: 'Perm Sync True',
          api_dataset_server_json: JSON.stringify({ permissionSync: true }),
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: permDeletedId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Deleted Root',
          delete_time: new Date('2026-01-01T00:00:00.000Z')
        }
      });
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: permAutoSyncId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.websiteDataset,
          name: 'Auto Sync DS',
          auto_sync: 1,
          next_sync_at: new Date('2026-02-01T00:00:00.000Z'),
          delete_time: null
        }
      });
      // 验证过期权限任务同毫秒跨页扫描（50 + 1）及新鲜/软删对照过滤。
      const staleTaskAt = new Date('2020-01-01T00:00:00.123Z');
      const staleTaskPayload = {
        enable: true,
        progress: { runId: 'stale-run-1', step: 2, building: true }
      };
      const staleTaskIds = Array.from({ length: 51 }, () => createEntityId()).sort();
      const staleTaskId = staleTaskIds[0]!;
      for (const taskId of staleTaskIds) {
        await ctx.insertRawRow({
          table: DatasetTableName,
          row: {
            _id: taskId,
            team_id: teamId,
            tmb_id: tmbId,
            type: DatasetTypeEnum.dataset,
            name: 'Stale Permission Task DS',
            collection_permission_enabled: 0,
            collection_permission_task_enable: 1,
            collection_permission_task_run_id: Buffer.from(staleTaskPayload.progress.runId, 'utf8'),
            collection_permission_task_step: staleTaskPayload.progress.step,
            collection_permission_task_json: JSON.stringify(staleTaskPayload),
            collection_permission_task_updated_at: staleTaskAt,
            delete_time: null
          }
        });
      }
      const freshTaskId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: freshTaskId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Fresh Permission Task DS',
          collection_permission_enabled: 0,
          collection_permission_task_enable: 1,
          collection_permission_task_run_id: Buffer.from(staleTaskPayload.progress.runId, 'utf8'),
          collection_permission_task_step: staleTaskPayload.progress.step,
          collection_permission_task_json: JSON.stringify(staleTaskPayload),
          collection_permission_task_updated_at: new Date(),
          delete_time: null
        }
      });
      const deletedTaskId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: deletedTaskId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Deleted Permission Task DS',
          collection_permission_enabled: 0,
          collection_permission_task_enable: 1,
          collection_permission_task_run_id: Buffer.from(staleTaskPayload.progress.runId, 'utf8'),
          collection_permission_task_step: staleTaskPayload.progress.step,
          collection_permission_task_json: JSON.stringify(staleTaskPayload),
          collection_permission_task_updated_at: staleTaskAt,
          delete_time: new Date('2020-01-02T00:00:00.000Z')
        }
      });
      // 过期重建任务同毫秒跨页扫描样本（50 + 1）及新鲜/软删对照，验证 fg_ds_rebuild_task_upd 两页游标 OR 扫描。
      const staleRebuildAt = new Date('2020-01-02T00:00:00.123Z');
      const staleRebuildPayload = {
        kind: 'embedding' as const,
        runId: 'rebuild-run-1',
        step: 1,
        affectedDataCount: 0,
        vectorModelId: '507f1f77bcf86cd799439021',
        tmbId,
        disableImageIndex: false
      };
      const staleRebuildIds = Array.from({ length: 51 }, () => createEntityId()).sort();
      for (const rebuildId of staleRebuildIds) {
        await ctx.insertRawRow({
          table: DatasetTableName,
          row: {
            _id: rebuildId,
            team_id: teamId,
            tmb_id: tmbId,
            type: DatasetTypeEnum.dataset,
            name: 'Stale Rebuild Task DS',
            rebuild_task_json: JSON.stringify(staleRebuildPayload),
            rebuild_task_run_id: Buffer.from(staleRebuildPayload.runId, 'utf8'),
            rebuild_task_step: staleRebuildPayload.step,
            rebuild_task_updated_at: staleRebuildAt,
            delete_time: null
          }
        });
      }
      const freshRebuildId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: freshRebuildId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Fresh Rebuild Task DS',
          rebuild_task_json: JSON.stringify(staleRebuildPayload),
          rebuild_task_run_id: Buffer.from(staleRebuildPayload.runId, 'utf8'),
          rebuild_task_step: staleRebuildPayload.step,
          rebuild_task_updated_at: new Date(),
          delete_time: null
        }
      });
      const deletedRebuildId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: deletedRebuildId,
          team_id: teamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Deleted Rebuild Task DS',
          rebuild_task_json: JSON.stringify(staleRebuildPayload),
          rebuild_task_run_id: Buffer.from(staleRebuildPayload.runId, 'utf8'),
          rebuild_task_step: staleRebuildPayload.step,
          rebuild_task_updated_at: staleRebuildAt,
          delete_time: new Date('2020-01-03T00:00:00.000Z')
        }
      });

      // 5c. 内存归并排序双 NULL update_time 与 1970 年前时间戳稳定决胜（无 NaN / 正确回落 _id 副键）
      const sortTeamId = createEntityId();
      const nullTimeLowId = '000000000000000000000001';
      const nullTimeHighId = '000000000000000000000002';
      const preEpochId = '000000000000000000000003';
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: nullTimeLowId,
          team_id: sortTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Null Time Low',
          update_time: null,
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: nullTimeHighId,
          team_id: sortTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Null Time High',
          update_time: null,
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: DatasetTableName,
        row: {
          _id: preEpochId,
          team_id: sortTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'Pre Epoch',
          update_time: new Date('1960-01-01T00:00:00.000Z'),
          delete_time: null
        }
      });
      const overBudgetAccessIds = [
        nullTimeLowId,
        nullTimeHighId,
        preEpochId,
        ...Array.from({ length: 1500 }, () => createEntityId())
      ];
      const overBudgetList = await repo.findActivePageForList({
        teamId: sortTeamId,
        access: { kind: 'ids', datasetIds: overBudgetAccessIds },
        parentScope: { kind: 'any' },
        offset: 0,
        limit: 10
      });
      expect(overBudgetList.list.map((item) => item._id)).toEqual([
        preEpochId,
        nullTimeHighId,
        nullTimeLowId
      ]);
      const cardMergeIds = [
        nullTimeLowId,
        nullTimeHighId,
        preEpochId,
        ...Array.from({ length: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 5 }, () => createEntityId())
      ];
      const mergedCards = await repo.listActiveAccessibleCardsByIds({
        teamId: sortTeamId,
        ids: cardMergeIds
      });
      expect(mergedCards.map((item) => item._id)).toEqual([
        preEpochId,
        nullTimeHighId,
        nullTimeLowId
      ]);

      // 6. 首行校验外方言事务（即使空数组或非法 ID）
      const fakeMongoTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      }).session;
      await expect(
        repo.findRebuildTask({ teamId: 'invalid', datasetId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.lockForIndexWrite({ teamId: 'invalid', datasetId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.advanceRebuildTask({ teamId: 'invalid', datasetId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.advancePermissionTask({ teamId: 'invalid', datasetId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.consumeWebsiteRebuild({
          teamId,
          datasetId: 'invalid',
          updateTime: new Date(),
          tx: fakeMongoTx
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.findById({ id: 'invalid', teamId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.listNamesByIds({ ids: [], tx: fakeMongoTx })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.markDeleted({ teamId: 'invalid', datasetIds: [], tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);

      // 7. 灌入多租户噪声行（主表 + 祖先子表 + 自动同步续页样本）+ ANALYZE TABLE + SeekDB EXPLAIN 断言命中索引
      const executor = getOceanBaseExecutor<DatasetDatabase>();
      const noiseRows = [];
      const noiseAncestorRows: Array<{
        team_id: string;
        dataset_id: string;
        ancestor_id: string;
        seq: number;
      }> = [];
      for (let t = 0; t < 20; t += 1) {
        const noiseTeamId = createEntityId();
        const noiseTmbId = createEntityId();
        const noiseRootId = createEntityId();
        noiseRows.push({
          _id: noiseRootId,
          parent_id: null,
          ancestor_ids_json: JSON.stringify([]),
          user_id: null,
          team_id: noiseTeamId,
          tmb_id: noiseTmbId,
          type: DatasetTypeEnum.folder,
          avatar: null,
          name: `Noise Root ${t}`,
          intro: '',
          create_time: new Date(),
          update_time: new Date(),
          vector_model: null,
          vector_model_id: null,
          agent_model: null,
          agent_model_id: null,
          vlm_model: null,
          vlm_model_id: null,
          model_issues_json: null,
          website_config_json: null,
          website_rebuild_pending: null,
          chunk_settings_json: null,
          sangfor_file_parse_config_json: null,
          inherit_permission: 1,
          collection_permission_enabled: 0,
          collection_permission_task_enable: null,
          collection_permission_task_run_id: null,
          collection_permission_task_step: null,
          collection_permission_task_json: null,
          collection_permission_task_updated_at: null,
          collection_permission_version: 0,
          sync_scope_version: 0,
          vector_data_json: null,
          api_dataset_server_json: null,
          delete_time: null,
          auto_sync: null,
          next_sync_at: null,
          sync_all: 0,
          external_read_url: null,
          default_permission: null,
          api_server_json: null,
          feishu_server_json: null,
          yuque_server_json: null,
          dingtalk_server_json: null
        });
        for (let i = 0; i < 40; i += 1) {
          const dsId = createEntityId();
          const isSubFolder = i < 12;
          noiseRows.push({
            _id: dsId,
            parent_id: isSubFolder ? noiseRootId : null,
            ancestor_ids_json: isSubFolder ? JSON.stringify([noiseRootId]) : null,
            user_id: null,
            team_id: noiseTeamId,
            tmb_id: noiseTmbId,
            type: isSubFolder ? DatasetTypeEnum.folder : DatasetTypeEnum.dataset,
            avatar: null,
            name: `Noise KB ${t}-${i}`,
            intro: '',
            create_time: new Date(),
            update_time: new Date(),
            vector_model: null,
            vector_model_id: `noise-vec-${i}`,
            agent_model: null,
            agent_model_id: `noise-agent-${i}`,
            vlm_model: null,
            vlm_model_id: null,
            model_issues_json: null,
            website_config_json: null,
            website_rebuild_pending: null,
            chunk_settings_json: null,
            sangfor_file_parse_config_json: null,
            inherit_permission: 1,
            collection_permission_enabled: 0,
            collection_permission_task_enable: null,
            collection_permission_task_run_id: null,
            collection_permission_task_step: null,
            collection_permission_task_json: null,
            collection_permission_task_updated_at: null,
            collection_permission_version: 0,
            sync_scope_version: 0,
            vector_data_json: null,
            api_dataset_server_json: null,
            delete_time: null,
            auto_sync: i >= 29 ? 1 : null,
            next_sync_at: i >= 29 ? new Date('2026-12-01T00:00:00.000Z') : null,
            sync_all: 0,
            external_read_url: null,
            default_permission: null,
            api_server_json: null,
            feishu_server_json: null,
            yuque_server_json: null,
            dingtalk_server_json: null
          });
          if (isSubFolder) {
            noiseAncestorRows.push({
              team_id: noiseTeamId,
              dataset_id: dsId,
              ancestor_id: noiseRootId,
              seq: 0
            });
          }
        }
      }
      for (let i = 0; i < noiseRows.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetTableName)
          .values(noiseRows.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      for (let i = 0; i < noiseAncestorRows.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetAncestorTableName)
          .values(noiseAncestorRows.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      // 专供 existingOnly=true 执行计划捕获的有效 modelIssues 记录（避免复用 L1799 已清空的 AgentModel-1）。
      const issueExplainDataset = await repo.create({
        data: {
          teamId,
          tmbId,
          name: 'OB Issue Explain KB',
          type: DatasetTypeEnum.dataset,
          agentModelId: 'AgentModel-Explain',
          modelIssues: [
            {
              slot: 'agent',
              modelId: 'AgentModel-Explain',
              status: 'invalid'
            }
          ]
        }
      });

      await sql.raw(`ANALYZE TABLE \`${DatasetTableName}\``).execute(executor);
      await sql.raw(`ANALYZE TABLE \`${DatasetAncestorTableName}\``).execute(executor);

      // 校验 datasets 物理列与类型（保留删除恢复与全局模型巡检依赖的生成列，任务 run_id 收窄为 MEDIUMBLOB）。
      const columnMeta = await sql<{ Field: string; Type: string }>`
        SHOW COLUMNS FROM \`${sql.raw(DatasetTableName)}\`
      `.execute(executor);
      const typeByField = new Map(
        columnMeta.rows.map((row) => [row.Field, row.Type.toLowerCase()])
      );
      expect(typeByField.has('vector_model_id_lower')).toBe(true);
      expect(typeByField.has('agent_model_id_lower')).toBe(true);
      expect(typeByField.has('vlm_model_id_lower')).toBe(true);
      expect(typeByField.has('has_model_issues')).toBe(true);
      expect(typeByField.has('is_deleted')).toBe(true);
      expect(typeByField.get('collection_permission_task_run_id')).toBe('mediumblob');
      expect(typeByField.get('rebuild_task_run_id')).toBe('mediumblob');

      const indexMeta = await sql<{ Key_name: string; Column_name: string; Seq_in_index: number }>`
        SHOW INDEX FROM \`${sql.raw(DatasetTableName)}\`
      `.execute(executor);
      const indexCols = new Map<string, string[]>();
      for (const row of indexMeta.rows) {
        const list = indexCols.get(row.Key_name) ?? [];
        list[row.Seq_in_index - 1] = row.Column_name;
        indexCols.set(row.Key_name, list);
      }
      expect(indexCols.get('fg_ds_team_model_issues')).toEqual([
        'team_id',
        'has_model_issues',
        'delete_time',
        'update_time',
        '_id'
      ]);
      expect(indexCols.get('fg_ds_has_issues_id')).toEqual(['has_model_issues', '_id']);
      expect(indexCols.get('fg_ds_vec_model_l')).toEqual(['vector_model_id_lower', '_id']);
      expect(indexCols.get('fg_ds_agent_model_l')).toEqual(['agent_model_id_lower', '_id']);
      expect(indexCols.get('fg_ds_vlm_model_l')).toEqual(['vlm_model_id_lower', '_id']);
      expect(indexCols.get('fg_ds_del_id')).toEqual(['is_deleted', 'delete_time', '_id']);
      expect(indexCols.get('fg_ds_perm_task_upd')).toEqual([
        'is_deleted',
        'collection_permission_task_updated_at',
        '_id'
      ]);
      expect(indexCols.get('fg_ds_rebuild_task_upd')).toEqual([
        'is_deleted',
        'rebuild_task_updated_at',
        '_id'
      ]);

      const dsPkPattern = /TABLE GET\s*\|\s*datasets\s*\|/;
      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetRepoToken
      });
      const hotQueries: Array<{
        name: string;
        minQueries?: number;
        expectedIndex: RegExp;
        run: () => Promise<void>;
      }> = [
        {
          name: 'listActiveDescendantFolderIdsByAncestor',
          expectedIndex: /fg_ds_anc_team_anc/,
          run: async () => {
            const result = await repo.listActiveDescendantFolderIdsByAncestor({
              teamId,
              ancestorId: rootFolder._id
            });
            expect(result).toContain(childFolder._id);
          }
        },
        {
          name: 'listDirectTreeChildren',
          expectedIndex: /fg_ds_team_del_parent/,
          run: async () => {
            const result = await repo.listDirectTreeChildren({
              teamId,
              parentIds: [rootFolder._id]
            });
            expect(result.map((row) => row._id)).toContain(childFolder._id);
          }
        },
        {
          name: 'findActivePageForList',
          expectedIndex: /fg_ds_team_del_utime|fg_ds_team_del_parent/,
          run: async () => {
            const result = await repo.findActivePageForList({
              teamId,
              access: { kind: 'all' },
              parentScope: { kind: 'any' },
              offset: 0,
              limit: 10
            });
            expect(result.list.length).toBeGreaterThan(0);
          }
        },
        {
          name: 'listModelIssueCandidates',
          expectedIndex: /fg_ds_team_model_issues/,
          run: async () => {
            const result = await repo.listModelIssueCandidates({ teamId });
            expect(result.map((row) => row._id)).toContain(issueExplainDataset._id);
          }
        },
        {
          name: 'findModelIssueScanPage(existingOnly=true)',
          expectedIndex: /fg_ds_team_model_issues|fg_ds_has_issues_id|fg_ds_team_type_id/,
          run: async () => {
            const result = await repo.findModelIssueScanPage({
              teamId,
              modelIds: ['AgentModel-Explain'],
              existingOnly: true,
              limit: 10
            });
            expect(result.map((row) => row._id)).toEqual([issueExplainDataset._id]);
          }
        },
        {
          name: 'findModelIssueScanPage(existingOnly=true, global)',
          expectedIndex: /fg_ds_has_issues_id/,
          run: async () => {
            const result = await repo.findModelIssueScanPage({
              modelIds: ['AgentModel-Explain'],
              existingOnly: true,
              limit: 200
            });
            expect(result.map((row) => row._id)).toEqual([issueExplainDataset._id]);
          }
        },
        {
          name: 'findModelIssueScanPage(existingOnly=false, small team)',
          expectedIndex:
            /fg_ds_(?:vec|agent|vlm)_model_l|fg_ds_team_del_utime|fg_ds_team_del_parent|fg_ds_team_type_id/,
          minQueries: 3,
          run: async () => {
            const result = await repo.findModelIssueScanPage({
              teamId,
              modelIds: ['VecModel-Case'],
              existingOnly: false,
              limit: 200
            });
            expect(result.map((row) => row._id)).toEqual([kb._id]);
          }
        },
        {
          name: 'findModelIssueScanPage(existingOnly=false, global high-selectivity)',
          expectedIndex: /fg_ds_(?:vec|agent|vlm)_model_l/,
          minQueries: 3,
          run: async () => {
            const result = await repo.findModelIssueScanPage({
              modelIds: ['VecModel-Case'],
              existingOnly: false,
              limit: 200
            });
            expect(result.map((row) => row._id)).toEqual([kb._id]);
          }
        },
        {
          name: 'iteratePermissionTasks(multi-page same-ms)',
          minQueries: 2,
          expectedIndex: /fg_ds_perm_task_upd/,
          run: async () => {
            const result = await Array.fromAsync(repo.iteratePermissionTasks(600000));
            expect(result.map((row) => row._id)).toEqual(staleTaskIds);
            expect(result.map((row) => row._id)).not.toContain(freshTaskId);
            expect(result.map((row) => row._id)).not.toContain(deletedTaskId);
            expect(result.length).toBe(51);
            expect(result[0]?.collectionPermissionTask).toEqual(staleTaskPayload);
          }
        },
        {
          name: 'iterateRebuildTasks(multi-page same-ms)',
          minQueries: 2,
          expectedIndex: /fg_ds_rebuild_task_upd/,
          run: async () => {
            const result = await Array.fromAsync(repo.iterateRebuildTasks(600000));
            expect(result.map((row) => row._id)).toEqual(staleRebuildIds);
            expect(result.map((row) => row._id)).not.toContain(freshRebuildId);
            expect(result.map((row) => row._id)).not.toContain(deletedRebuildId);
            expect(result.length).toBe(51);
            expect(result[0]?.rebuildTask).toMatchObject({
              ...staleRebuildPayload,
              updatedAt: staleRebuildAt
            });
          }
        },
        {
          name: 'findRebuildTask',
          expectedIndex: dsPkPattern,
          run: async () => {
            const result = await repo.findRebuildTask({
              teamId,
              datasetId: staleRebuildIds[0]!
            });
            expect(result).toEqual({ ...staleRebuildPayload, updatedAt: staleRebuildAt });
          }
        },
        {
          name: 'iterateDeletionRoots',
          expectedIndex: /fg_ds_del_id/,
          run: async () => {
            const result = await Array.fromAsync(repo.iterateDeletionRoots());
            expect(result.map((row) => row._id)).toContain(permDeletedId);
          }
        },
        {
          name: 'iterateAutoSyncSchedules(multi-page)',
          minQueries: 2,
          expectedIndex: /fg_ds_autosync/,
          run: async () => {
            const result = await Array.fromAsync(repo.iterateAutoSyncSchedules());
            expect(result.map((row) => row._id)).toContain(permAutoSyncId);
          }
        },
        {
          name: 'listCollectionPermissionStatesByParents',
          expectedIndex: /fg_ds_team_del_parent/,
          run: async () => {
            const result = await repo.listCollectionPermissionStatesByParents({
              teamId,
              parentIds: [rootFolder._id]
            });
            expect(result.map((row) => row._id)).toContain(childFolder._id);
          }
        }
      ];
      for (const target of hotQueries) {
        const captured = await captureNonTx(target.run);
        const tableQueries = captured.filter(
          (entry) => !/^\s*select\s+utc_timestamp\(/i.test(entry.sql)
        );
        expect(tableQueries.length, target.name).toBeGreaterThanOrEqual(target.minQueries ?? 1);
        const explains = await explainQueries(tableQueries);
        for (const explain of explains) {
          expect(explain.plan, `${target.name}: ${explain.sql}`).not.toContain('TABLE FULL SCAN');
          expect(explain.plan, `${target.name}: ${explain.sql}`).toMatch(target.expectedIndex);
        }
      }

      // 真实写删 EXPLAIN（在回滚事务内捕获，零污染）。
      const writeFolder = await repo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.folder,
          name: 'Explain Write Folder',
          parentId: rootFolder._id,
          ancestorIds: [rootFolder._id]
        }
      });
      const dsPkOrAncestorPattern =
        /TABLE GET\s*\|\s*datasets\s*\||TABLE (?:GET|RANGE SCAN)\s*\|\s*dataset_ancestors\s*\||fg_ds_anc_team_anc/;
      const writeTargets: Array<{
        name: string;
        expectedIndex: RegExp;
        requiredSqlOps: RegExp[];
        run: (tx: Parameters<Parameters<typeof captureRolledBackTx>[0]>[0]) => Promise<unknown>;
        assertResult: (result: unknown) => void;
      }> = [
        {
          name: 'updateConfigById',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.updateConfigById({
              id: permTrueId,
              data: { name: 'Renamed Explain', externalReadUrl: 'https://example.com/a\\b' },
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'advanceAutoSync',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.advanceAutoSync({
              datasetId: permAutoSyncId,
              expected: new Date('2026-02-01T00:00:00.000Z'),
              next: new Date('2026-02-02T00:00:00.000Z'),
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'updateEmbeddingModel',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.updateEmbeddingModel({
              teamId,
              datasetId: permTrueId,
              vectorModelId: 'vec-next',
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'updateLanguageModelReferences',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.updateLanguageModelReferences({
              teamId,
              datasetId: permTrueId,
              expected: {
                agentModelId: { kind: 'missing' },
                vlmModelId: { kind: 'missing' }
              },
              next: { agentModelId: 'agent-next' },
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'moveById(with ancestors)',
          expectedIndex: dsPkOrAncestorPattern,
          requiredSqlOps: [/^\s*update\b/i, /^\s*delete\b/i],
          run: (tx) =>
            repo.moveById({
              id: writeFolder._id,
              parentId: null,
              ancestorIds: [],
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'advancePermissionTask',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.advancePermissionTask({
              teamId,
              datasetId: staleTaskId,
              expected: staleTaskPayload,
              next: {
                enable: true,
                progress: { ...staleTaskPayload.progress, step: 3 }
              },
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'advanceRebuildTask',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.advanceRebuildTask({
              teamId,
              datasetId: staleRebuildIds[0]!,
              expected: staleRebuildPayload,
              next: { ...staleRebuildPayload, step: 2 },
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'lockForIndexWrite',
          expectedIndex: dsPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.lockForIndexWrite({
              teamId,
              datasetId: permTrueId,
              vectorModelId: '507f1f77bcf86cd799439021',
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'deleteByIds(with ancestors)',
          expectedIndex: dsPkOrAncestorPattern,
          requiredSqlOps: [/^\s*delete\b/i],
          run: (tx) =>
            repo.deleteByIds({
              teamId,
              datasetIds: [writeFolder._id],
              tx
            }),
          assertResult: (result) => expect(result).toBe(1)
        }
      ];
      for (const target of writeTargets) {
        let lastResult: unknown;
        const captured = await captureRolledBackTx(async (tx) => {
          lastResult = await target.run(tx);
        });
        target.assertResult(lastResult);
        for (const opPattern of target.requiredSqlOps) {
          expect(
            captured.some((entry) => opPattern.test(entry.sql)),
            `${target.name}: expected SQL matching ${opPattern}, got ${captured.map((entry) => entry.sql).join(' | ')}`
          ).toBe(true);
        }
        expect(captured.length, target.name).toBeGreaterThanOrEqual(1);
        const explains = await explainQueries(captured);
        expect(explains.length, target.name).toBeGreaterThanOrEqual(1);
        for (const explain of explains) {
          expect(explain.plan, `${target.name}: ${explain.sql}`).not.toContain('TABLE FULL SCAN');
          expect(explain.plan, `${target.name}: ${explain.sql}`).toMatch(target.expectedIndex);
        }
      }

      // 回归 Fix 1：首屏与续页均走 fg_ds_del_id 范围扫描（非全索引 MIN..MAX），父节点探测走 PRIMARY TABLE GET，
      // 且同毫秒 deleteTime 跨页不重不漏（排除同团队已删子节点，保留孤儿已删子节点与跨团队已删子节点）。
      const sameDeleteTime = new Date('2026-12-01T00:00:00.123Z');
      const rootTeamId = createEntityId();
      const crossTeamId = createEntityId();
      const rootIds: string[] = [];
      const sameMsRows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 105; i += 1) {
        const rid = createEntityId();
        rootIds.push(rid);
        sameMsRows.push({
          _id: rid,
          team_id: rootTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.folder,
          name: `del-root-${i}`,
          parent_id: null,
          delete_time: sameDeleteTime,
          create_time: sameDeleteTime,
          update_time: sameDeleteTime
        });
      }
      // 插入已标删同团队子节点（父节点同样同毫秒已标删），不应被当作根吐出。
      const deletedChildId = createEntityId();
      sameMsRows.push({
        _id: deletedChildId,
        team_id: rootTeamId,
        tmb_id: tmbId,
        type: DatasetTypeEnum.dataset,
        name: 'del-child',
        parent_id: rootIds[0]!,
        delete_time: sameDeleteTime,
        create_time: sameDeleteTime,
        update_time: sameDeleteTime
      });
      // 插入孤儿已标删子节点（parent_id 指向不存在节点），仍应作为根吐出。
      const orphanDeletedId = createEntityId();
      sameMsRows.push({
        _id: orphanDeletedId,
        team_id: rootTeamId,
        tmb_id: tmbId,
        type: DatasetTypeEnum.dataset,
        name: 'del-orphan-child',
        parent_id: createEntityId(),
        delete_time: sameDeleteTime,
        create_time: sameDeleteTime,
        update_time: sameDeleteTime
      });
      // 插入跨团队已标删子节点（parent_id 指向 rootTeamId 的已删父节点），不应被跨团队排除。
      const crossTeamDeletedChildId = createEntityId();
      sameMsRows.push({
        _id: crossTeamDeletedChildId,
        team_id: crossTeamId,
        tmb_id: tmbId,
        type: DatasetTypeEnum.dataset,
        name: 'del-cross-team-child',
        parent_id: rootIds[0]!,
        delete_time: sameDeleteTime,
        create_time: sameDeleteTime,
        update_time: sameDeleteTime
      });
      await executor
        .insertInto(DatasetTableName)
        .values(sameMsRows as any)
        .execute();
      await sql.raw(`ANALYZE TABLE \`${DatasetTableName}\``).execute(executor);
      const delCaptured = await captureNonTx(() => Array.fromAsync(repo.iterateDeletionRoots()));
      const delExplains = await explainQueries(delCaptured);
      const firstPageExplains = delExplains.filter(
        (e) =>
          e.sql.includes('`is_deleted` =') &&
          !e.sql.includes('`delete_time` >=') &&
          !e.sql.includes('`_id` in')
      );
      const nextPageExplains = delExplains.filter(
        (e) => e.sql.includes('`is_deleted` =') && e.sql.includes('`delete_time` >=')
      );
      const parentProbeExplains = delExplains.filter(
        (e) => e.sql.includes('`_id` in') && e.sql.includes('`delete_time` is not null')
      );
      expect(firstPageExplains.length).toBeGreaterThanOrEqual(1);
      expect(nextPageExplains.length).toBeGreaterThanOrEqual(1);
      expect(parentProbeExplains.length).toBeGreaterThanOrEqual(1);
      for (const explain of firstPageExplains) {
        expect(explain.plan, `iterateDeletionRoots first page: ${explain.sql}`).toContain(
          'fg_ds_del_id'
        );
        expect(explain.plan, `iterateDeletionRoots first page: ${explain.sql}`).not.toContain(
          'TABLE FULL SCAN'
        );
        expect(explain.plan, `iterateDeletionRoots first page: ${explain.sql}`).not.toMatch(
          /range\(\s*MIN\s*,\s*MIN(?:\s*,\s*MIN)?\s*;\s*MAX\s*,\s*MAX(?:\s*,\s*MAX)?\s*\)/i
        );
      }
      for (const explain of nextPageExplains) {
        expect(explain.plan, `iterateDeletionRoots next page: ${explain.sql}`).toContain(
          'fg_ds_del_id'
        );
        expect(explain.plan, `iterateDeletionRoots next page: ${explain.sql}`).not.toContain(
          'TABLE FULL SCAN'
        );
      }
      for (const explain of parentProbeExplains) {
        expect(explain.plan, `iterateDeletionRoots parent probe: ${explain.sql}`).toContain(
          'TABLE GET'
        );
        // OceanBase/SeekDB 主键点查在 EXPLAIN 中显示为 TABLE GET + range_key([datasets._id])（无二级索引回表）。
        expect(explain.plan, `iterateDeletionRoots parent probe: ${explain.sql}`).toContain(
          'range_key([datasets._id])'
        );
        expect(explain.plan, `iterateDeletionRoots parent probe: ${explain.sql}`).not.toContain(
          'TABLE FULL SCAN'
        );
      }
      const allYielded = await Array.fromAsync(repo.iterateDeletionRoots());
      const yieldedForTeam = allYielded
        .filter((item) => item.teamId === rootTeamId)
        .map((item) => item._id);
      const expectedRootTeamIds = [...rootIds, orphanDeletedId].sort();
      expect(new Set(yieldedForTeam).size).toBe(expectedRootTeamIds.length);
      expect(yieldedForTeam).not.toContain(deletedChildId);
      expect(yieldedForTeam.sort()).toEqual(expectedRootTeamIds);
      const yieldedForCrossTeam = allYielded
        .filter((item) => item.teamId === crossTeamId)
        .map((item) => item._id);
      expect(yieldedForCrossTeam).toEqual([crossTeamDeletedChildId]);

      // 回归 Fix 3：teamOwnerWithoutApiDataset + 1,500 accessDatasetIds + 25 普通知识库：
      // findActivePageForList({ offset: 0, limit: 1 }) 计数走 COUNT(*)、取页带 LIMIT，
      // listActiveVisibleLinks 仅投影窄列（不含 intro/avatar/chunk_settings_json）。
      const listBudgetTeam = createEntityId();
      const ownerTmb = createEntityId();
      const otherTmb = createEntityId();
      const ordinaryRows: Array<{ _id: string; updateTime: Date }> = [];
      for (let i = 0; i < 25; i += 1) {
        const created = await repo.create({
          data: {
            teamId: listBudgetTeam,
            tmbId: otherTmb,
            name: `ordinary-${i}`,
            intro: `intro-${i}`,
            updateTime: new Date(`2026-10-01T00:00:${String(i).padStart(2, '0')}.000Z`)
          }
        });
        ordinaryRows.push({ _id: created._id, updateTime: created.updateTime! });
      }
      const grantedApiDs = await repo.create({
        data: {
          teamId: listBudgetTeam,
          tmbId: otherTmb,
          name: 'granted-api-ds',
          updateTime: new Date('2026-10-02T00:00:00.000Z'),
          apiDatasetServer: { apiServer: { baseUrl: 'https://example.com', authorization: 'k' } }
        }
      });
      // 未授权的他人 API 库，不应被返回。
      await repo.create({
        data: {
          teamId: listBudgetTeam,
          tmbId: otherTmb,
          name: 'ungranted-api-ds',
          updateTime: new Date('2026-10-03T00:00:00.000Z'),
          apiDatasetServer: { apiServer: { baseUrl: 'https://example.com', authorization: 'k2' } }
        }
      });
      const bigAccessIds = [
        grantedApiDs._id,
        ...Array.from({ length: 1499 }, () => createEntityId())
      ];
      const pageCaptured = await captureNonTx(() =>
        repo.findActivePageForList({
          teamId: listBudgetTeam,
          access: {
            kind: 'teamOwnerWithoutApiDataset',
            ownerTmbId: ownerTmb,
            datasetIds: bigAccessIds
          },
          parentScope: { kind: 'any' },
          offset: 0,
          limit: 1
        })
      );
      const countSqls = pageCaptured.filter((q) => /\bcount\s*\(\s*\*\s*\)/i.test(q.sql));
      const fetchSqls = pageCaptured.filter((q) => !/\bcount\s*\(\s*\*\s*\)/i.test(q.sql));
      expect(countSqls.length).toBeGreaterThanOrEqual(4);
      expect(fetchSqls.length).toBeGreaterThanOrEqual(4);
      expect(
        fetchSqls.every(
          (q) =>
            /\blimit\s+1\b/i.test(q.sql) ||
            (/\blimit\s+\?/i.test(q.sql) && q.parameters[q.parameters.length - 1] === 1)
        )
      ).toBe(true);
      const pageResult = await repo.findActivePageForList({
        teamId: listBudgetTeam,
        access: {
          kind: 'teamOwnerWithoutApiDataset',
          ownerTmbId: ownerTmb,
          datasetIds: bigAccessIds
        },
        parentScope: { kind: 'any' },
        offset: 0,
        limit: 1
      });
      expect(pageResult.total).toBe(26);
      expect(pageResult.list.map((r) => r._id)).toEqual([grantedApiDs._id]);

      const linksCaptured = await captureNonTx(() =>
        repo.listActiveVisibleLinks({
          teamId: listBudgetTeam,
          access: {
            kind: 'teamOwnerWithoutApiDataset',
            ownerTmbId: ownerTmb,
            datasetIds: bigAccessIds
          },
          parentScope: { kind: 'any' }
        })
      );
      expect(linksCaptured.length).toBeGreaterThanOrEqual(4);
      for (const q of linksCaptured) {
        const selectPart = q.sql.split(/\bfrom\b/i)[0] ?? '';
        expect(selectPart).not.toContain('intro');
        expect(selectPart).not.toContain('avatar');
        expect(selectPart).not.toContain('chunk_settings_json');
        expect(/\blimit\s+(?:500|\?)/i.test(q.sql)).toBe(true);
      }
      const linksResult = await repo.listActiveVisibleLinks({
        teamId: listBudgetTeam,
        access: {
          kind: 'teamOwnerWithoutApiDataset',
          ownerTmbId: ownerTmb,
          datasetIds: bigAccessIds
        },
        parentScope: { kind: 'any' }
      });
      const expectedVisibleIds = [grantedApiDs._id, ...ordinaryRows.map((r) => r._id)].sort();
      expect(linksResult.map((r) => r._id).sort()).toEqual(expectedVisibleIds);

      // 回归系统模型全局巡检与模型迭代器：追加 50 租户 × 60 = 3,000 条更大 _id 的无关噪声行（使目标行位于噪声之前，
      // 防止续页因表尾仅剩 5 行误命中 PRIMARY），按生产 LIMIT 200 验证稀疏、集中、多模型 IN 及跨槽去重/懒预取。
      const sparseIssueModel = `sparse-issue-${createEntityId()}`;
      const sparseRefModel = `sparse-ref-${createEntityId()}`;
      const concModel = `conc-model-${createEntityId()}`;
      const dedupModel = `dedup-model-${createEntityId()}`;
      const concTeamId = createEntityId();
      const dedupTeamId = createEntityId();
      // 使用较早时间戳前缀（合法 24-hex ObjectId）构造目标行，确保与后续 3,000 条新租户噪声行落在不同 _id 直方图桶中，
      // 真实复现生产跨时间分布下的续页选择性（避免同秒生成导致 OB 直方图误估范围而偏离二级索引）。
      const olderEntityId = () => `60000000${createEntityId().slice(8)}`;
      const sparseIssueIds: string[] = [];
      const sparseRefIds: string[] = [];
      const concIds: string[] = [];
      const scanFixtureRows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 2; i += 1) {
        const id = olderEntityId();
        sparseIssueIds.push(id);
        scanFixtureRows.push({
          _id: id,
          team_id: createEntityId(),
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: `sparse-issue-${i}`,
          agent_model_id: sparseIssueModel,
          model_issues_json: JSON.stringify([
            { slot: 'agent', modelId: sparseIssueModel, status: 'invalid' }
          ]),
          delete_time: null
        });
      }
      const sparseRefSlots: Array<'vector_model_id' | 'agent_model_id' | 'vlm_model_id'> = [
        'vector_model_id',
        'agent_model_id',
        'vlm_model_id'
      ];
      for (const [i, slot] of sparseRefSlots.entries()) {
        const id = olderEntityId();
        sparseRefIds.push(id);
        scanFixtureRows.push({
          _id: id,
          team_id: createEntityId(),
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: `sparse-ref-${i}`,
          [slot]: sparseRefModel,
          delete_time: null
        });
      }
      for (let i = 0; i < 205; i += 1) {
        const id = olderEntityId();
        concIds.push(id);
        scanFixtureRows.push({
          _id: id,
          team_id: concTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: `conc-scan-${i}`,
          agent_model_id: concModel,
          model_issues_json: JSON.stringify([
            { slot: 'agent', modelId: concModel, status: 'invalid' }
          ]),
          delete_time: null
        });
      }
      const dedupId = olderEntityId();
      scanFixtureRows.push({
        _id: dedupId,
        team_id: dedupTeamId,
        tmb_id: tmbId,
        type: DatasetTypeEnum.dataset,
        name: 'cross-slot-dedup',
        vector_model_id: dedupModel,
        agent_model_id: dedupModel,
        delete_time: null
      });
      // 大规模合法小写 24-hex 模型数组（1,502 项唯一 + 1 项大写重复 → 4 片：500/500/500/2）：
      // 目标行跨片与跨槽分布且全部位于 3,000 条新租户噪声之前，验证单片 IN <= 500、全局无全扫、跨片顺序与去重。
      const bigHexTeamId = createEntityId();
      const bigHexVecModel = createEntityId();
      const bigHexAgentModel = createEntityId();
      const bigHexVlmModel = createEntityId();
      const bigHexNoiseIds = Array.from(
        { length: 1499 },
        (_, i) => `90000000${String(i).padStart(16, '0')}`
      );
      const bigHexModelIds = [
        bigHexVecModel,
        ...bigHexNoiseIds.slice(0, 999),
        bigHexAgentModel,
        ...bigHexNoiseIds.slice(999, 1499),
        bigHexVlmModel,
        bigHexVecModel.toUpperCase()
      ];
      const bigHexTargetIds: string[] = [];
      for (let i = 0; i < 204; i += 1) {
        const id = olderEntityId();
        bigHexTargetIds.push(id);
        scanFixtureRows.push({
          _id: id,
          team_id: bigHexTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: `big-hex-agent-${i}`,
          agent_model_id: bigHexAgentModel,
          delete_time: null
        });
      }
      const bigHexVecOnlyId = olderEntityId();
      const bigHexVlmOnlyId = olderEntityId();
      const bigHexCrossChunkDedupId = olderEntityId();
      bigHexTargetIds.push(bigHexVecOnlyId, bigHexVlmOnlyId, bigHexCrossChunkDedupId);
      scanFixtureRows.push(
        {
          _id: bigHexVecOnlyId,
          team_id: bigHexTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'big-hex-vec-only',
          vector_model_id: bigHexVecModel,
          delete_time: null
        },
        {
          _id: bigHexVlmOnlyId,
          team_id: bigHexTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'big-hex-vlm-only',
          vlm_model_id: bigHexVlmModel,
          delete_time: null
        },
        {
          _id: bigHexCrossChunkDedupId,
          team_id: bigHexTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: 'big-hex-cross-chunk-dedup',
          vector_model_id: bigHexVecModel,
          agent_model_id: bigHexAgentModel,
          vlm_model_id: bigHexVlmModel,
          delete_time: null
        }
      );
      const tailNoiseRows: Array<Record<string, unknown>> = [];
      for (let t = 0; t < 50; t += 1) {
        const tailTeamId = createEntityId();
        const tailTmbId = createEntityId();
        for (let i = 0; i < 60; i += 1) {
          tailNoiseRows.push({
            _id: createEntityId(),
            team_id: tailTeamId,
            tmb_id: tailTmbId,
            type: DatasetTypeEnum.dataset,
            name: `tail-noise-${t}-${i}`,
            vector_model_id: `tail-vec-${t}-${i}`,
            agent_model_id: `tail-agt-${t}-${i}`,
            vlm_model_id: null,
            model_issues_json: null,
            delete_time: null
          });
        }
      }
      for (const batchSource of [scanFixtureRows, tailNoiseRows]) {
        for (let i = 0; i < batchSource.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
          await executor
            .insertInto(DatasetTableName)
            .values(batchSource.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) as any)
            .execute();
        }
      }
      await sql.raw(`ANALYZE TABLE \`${DatasetTableName}\``).execute(executor);
      sparseIssueIds.sort();
      sparseRefIds.sort();
      concIds.sort();
      bigHexTargetIds.sort();
      expect(String(tailNoiseRows[0]!._id) > concIds[concIds.length - 1]!).toBe(true);
      expect(String(tailNoiseRows[0]!._id) > bigHexTargetIds[bigHexTargetIds.length - 1]!).toBe(
        true
      );

      const assertLimit200AndIndex = async ({
        label,
        expectedIndex,
        continuationIndex,
        maxInItems,
        minQueries,
        exactQueries,
        requireContinuation,
        run
      }: {
        label: string;
        expectedIndex: RegExp;
        continuationIndex?: RegExp;
        maxInItems?: number;
        minQueries?: number;
        exactQueries?: number;
        requireContinuation: boolean;
        run: () => Promise<void>;
      }) => {
        const captured = await captureNonTx(run);
        if (exactQueries !== undefined) {
          expect(captured.length, label).toBe(exactQueries);
        } else {
          expect(captured.length, label).toBeGreaterThanOrEqual(minQueries ?? 1);
        }
        expect(
          captured.every(
            (q) =>
              /\blimit\s+200\b/i.test(q.sql) ||
              (/\blimit\s+\?/i.test(q.sql) && q.parameters[q.parameters.length - 1] === 200)
          ),
          `${label}: expected LIMIT 200 on all queries`
        ).toBe(true);
        if (maxInItems !== undefined) {
          for (const q of captured) {
            for (const match of q.sql.matchAll(/\bin\s*\(([^)]+)\)/gi)) {
              const itemCount = match[1]!.split(',').length;
              expect(
                itemCount,
                `${label}: IN list size ${itemCount} > ${maxInItems}`
              ).toBeLessThanOrEqual(maxInItems);
            }
          }
        }
        if (requireContinuation) {
          expect(
            captured.some((q) => /`_id`\s*>\s*/i.test(q.sql)),
            `${label}: expected continuation query with _id > ?`
          ).toBe(true);
        }
        const explains = await explainQueries(captured);
        for (const explain of explains) {
          expect(explain.plan, `${label}: ${explain.sql}`).not.toContain('TABLE FULL SCAN');
          const isContinuation = /`_id`\s*>\s*/i.test(explain.sql);
          if (!isContinuation && maxInItems !== undefined) {
            expect(explain.plan, `${label}: ${explain.sql}`).not.toContain('HASH JOIN');
          }
          const pattern =
            isContinuation && continuationIndex !== undefined ? continuationIndex : expectedIndex;
          expect(explain.plan, `${label}: ${explain.sql}`).toMatch(pattern);
        }
      };

      const globalModelIndexPattern = /fg_ds_(?:vec|agent|vlm)_model_l/;
      const globalModelOrPrimaryRangePattern =
        /fg_ds_(?:vec|agent|vlm)_model_l|TABLE RANGE SCAN\s*\|\s*datasets\s*\|/;
      const teamOrModelIndexPattern =
        /fg_ds_(?:vec|agent|vlm)_model_l|fg_ds_team_del_utime|fg_ds_team_del_parent|fg_ds_team_type_id/;
      const teamOrModelOrPrimaryRangePattern =
        /fg_ds_(?:vec|agent|vlm)_model_l|fg_ds_team_del_utime|fg_ds_team_del_parent|fg_ds_team_type_id|TABLE RANGE SCAN\s*\|\s*datasets\s*\|/;

      // 全局 existingOnly=true：稀疏与集中首页及续页（LIMIT 200）均走 fg_ds_has_issues_id。
      await assertLimit200AndIndex({
        label: 'global existingOnly=true sparse p1',
        expectedIndex: /fg_ds_has_issues_id/,
        minQueries: 1,
        requireContinuation: false,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [sparseIssueModel],
            existingOnly: true,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(sparseIssueIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=true sparse p2',
        expectedIndex: /fg_ds_has_issues_id/,
        minQueries: 1,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            afterDatasetId: sparseIssueIds[0],
            modelIds: [sparseIssueModel],
            existingOnly: true,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual([sparseIssueIds[1]]);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=true concentrated p1+p2',
        expectedIndex: /fg_ds_has_issues_id/,
        minQueries: 2,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [concModel],
            existingOnly: true,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(concIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=true concentrated explicit p2',
        expectedIndex: /fg_ds_has_issues_id/,
        minQueries: 1,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            afterDatasetId: concIds[199],
            modelIds: [concModel],
            existingOnly: true,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(concIds.slice(200));
        }
      });

      // 全局 existingOnly=false：稀疏（跨三槽）、集中（205 命中）、多模型 IN 及 limit=200 懒预取均按单列走 fg_ds_*_model_l。
      await assertLimit200AndIndex({
        label: 'global existingOnly=false sparse p1',
        expectedIndex: globalModelIndexPattern,
        minQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [sparseRefModel],
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(sparseRefIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false sparse p2',
        expectedIndex: globalModelIndexPattern,
        minQueries: 3,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            afterDatasetId: sparseRefIds[0],
            modelIds: [sparseRefModel],
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(sparseRefIds.slice(1));
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false concentrated p1+p2',
        expectedIndex: globalModelIndexPattern,
        minQueries: 4,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [concModel],
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(concIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false concentrated limit=200 lazy refill',
        expectedIndex: globalModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [concModel],
            existingOnly: false,
            limit: 200
          });
          expect(rows.map((r) => r._id)).toEqual(concIds.slice(0, 200));
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false concentrated explicit p2',
        expectedIndex: globalModelIndexPattern,
        minQueries: 3,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            afterDatasetId: concIds[199],
            modelIds: [concModel],
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(concIds.slice(200));
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false multi-model IN p1+p2',
        expectedIndex: globalModelIndexPattern,
        minQueries: 4,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [sparseRefModel, concModel],
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual([...sparseRefIds, ...concIds].sort());
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false cross-slot dedup',
        expectedIndex: globalModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: [dedupModel],
            existingOnly: false,
            limit: 200
          });
          expect(rows.map((r) => r._id)).toEqual([dedupId]);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false large 24-hex array p1+p2',
        expectedIndex: globalModelIndexPattern,
        continuationIndex: globalModelOrPrimaryRangePattern,
        maxInItems: 500,
        minQueries: 13,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: bigHexModelIds,
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(bigHexTargetIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false large 24-hex array limit=200 lazy refill',
        expectedIndex: globalModelIndexPattern,
        maxInItems: 500,
        exactQueries: 12,
        requireContinuation: false,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            modelIds: bigHexModelIds,
            existingOnly: false,
            limit: 200
          });
          expect(rows.map((r) => r._id)).toEqual(bigHexTargetIds.slice(0, 200));
        }
      });
      await assertLimit200AndIndex({
        label: 'global existingOnly=false large 24-hex array explicit p2',
        expectedIndex: globalModelOrPrimaryRangePattern,
        continuationIndex: globalModelOrPrimaryRangePattern,
        maxInItems: 500,
        minQueries: 12,
        requireContinuation: true,
        run: async () => {
          const rows = await repo.findModelIssueScanPage({
            afterDatasetId: bigHexTargetIds[199],
            modelIds: bigHexModelIds,
            existingOnly: false,
            limit: 500
          });
          expect(rows.map((r) => r._id)).toEqual(bigHexTargetIds.slice(200));
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReferences large 24-hex array cross-chunk',
        expectedIndex: teamOrModelIndexPattern,
        continuationIndex: teamOrModelOrPrimaryRangePattern,
        maxInItems: 500,
        minQueries: 13,
        requireContinuation: true,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReferences({ teamId: bigHexTeamId, modelIds: bigHexModelIds })
          );
          expect(rows.map((r) => r._id)).toEqual(bigHexTargetIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReplacementRows large 24-hex array cross-chunk',
        expectedIndex: teamOrModelIndexPattern,
        continuationIndex: teamOrModelOrPrimaryRangePattern,
        maxInItems: 500,
        minQueries: 13,
        requireContinuation: true,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReplacementRows({ teamId: bigHexTeamId, modelIds: bigHexModelIds })
          );
          expect(rows.map((r) => r._id)).toEqual(bigHexTargetIds);
        }
      });

      // 两个模型迭代器（iterateModelReferences / iterateModelReplacementRows）：首页、续页（LIMIT 200）与跨槽去重无全扫。
      await assertLimit200AndIndex({
        label: 'iterateModelReferences concentrated p1+p2',
        expectedIndex: teamOrModelIndexPattern,
        minQueries: 4,
        requireContinuation: true,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReferences({ teamId: concTeamId, modelIds: [concModel] })
          );
          expect(rows.map((r) => r._id)).toEqual(concIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReplacementRows concentrated p1+p2',
        expectedIndex: teamOrModelIndexPattern,
        minQueries: 4,
        requireContinuation: true,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReplacementRows({ teamId: concTeamId, modelIds: [concModel] })
          );
          expect(rows.map((r) => r._id)).toEqual(concIds);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReferences sparse',
        expectedIndex: teamOrModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReferences({ teamId, modelIds: ['VecModel-Case'] })
          );
          expect(rows.map((r) => r._id)).toEqual([kb._id]);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReplacementRows sparse',
        expectedIndex: teamOrModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReplacementRows({ teamId, modelIds: ['VecModel-Case'] })
          );
          expect(rows.map((r) => r._id)).toEqual([kb._id]);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReferences cross-slot dedup',
        expectedIndex: teamOrModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReferences({ teamId: dedupTeamId, modelIds: [dedupModel] })
          );
          expect(rows.map((r) => r._id)).toEqual([dedupId]);
        }
      });
      await assertLimit200AndIndex({
        label: 'iterateModelReplacementRows cross-slot dedup',
        expectedIndex: teamOrModelIndexPattern,
        exactQueries: 3,
        requireContinuation: false,
        run: async () => {
          const rows = await Array.fromAsync(
            repo.iterateModelReplacementRows({ teamId: dedupTeamId, modelIds: [dedupModel] })
          );
          expect(rows.map((r) => r._id)).toEqual([dedupId]);
        }
      });
    }, 240_000);

    it('matches Mongo limit semantics for findModelIssueScanPage (0=all, -1=1) and pages model iterators', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const modelId = `Model-Parity-${createEntityId()}`;
      const d1 = await repo.create({
        data: { teamId, tmbId, name: 'ds-1', agentModelId: modelId }
      });
      const d2 = await repo.create({
        data: { teamId, tmbId, name: 'ds-2', agentModelId: modelId }
      });

      const pagePos = await repo.findModelIssueScanPage({
        teamId,
        modelIds: [modelId],
        existingOnly: false,
        limit: 2
      });
      expect(pagePos.map((r) => r._id).sort()).toEqual([d1._id, d2._id].sort());

      const pageZero = await repo.findModelIssueScanPage({
        teamId,
        modelIds: [modelId],
        existingOnly: false,
        limit: 0
      });
      expect(pageZero.map((r) => r._id).sort()).toEqual([d1._id, d2._id].sort());

      const pageNeg = await repo.findModelIssueScanPage({
        teamId,
        modelIds: [modelId],
        existingOnly: false,
        limit: -1
      });
      expect(pageNeg).toHaveLength(1);

      // 验证单模型跨多页 iterateModelReferences / iterateModelReplacementRows 使用有界 LIMIT 分页且全量有序去重。
      const executor = getOceanBaseExecutor();
      const pagedTeamId = createEntityId();
      const pagedModel = `model-paged-${createEntityId()}`;
      const pagedIds: string[] = [];
      const pagedRows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 205; i += 1) {
        const id = createEntityId();
        pagedIds.push(id);
        pagedRows.push({
          _id: id,
          team_id: pagedTeamId,
          tmb_id: tmbId,
          type: DatasetTypeEnum.dataset,
          name: `paged-${i}`,
          agent_model_id: pagedModel,
          delete_time: null
        });
      }
      await executor
        .insertInto(DatasetTableName)
        .values(pagedRows as any)
        .execute();
      const capturedRefQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
      const { captureNonTx } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetRepoToken
      });
      const refCaptured = await captureNonTx(() =>
        Array.fromAsync(
          repo.iterateModelReferences({ teamId: pagedTeamId, modelIds: [pagedModel] })
        )
      );
      capturedRefQueries.push(...refCaptured);
      expect(capturedRefQueries.length).toBeGreaterThanOrEqual(2);
      expect(
        capturedRefQueries.every(
          (q) =>
            /\blimit\s+200\b/i.test(q.sql) ||
            (/\blimit\s+\?/i.test(q.sql) && q.parameters[q.parameters.length - 1] === 200)
        )
      ).toBe(true);
      const refOut = await Array.fromAsync(
        repo.iterateModelReferences({ teamId: pagedTeamId, modelIds: [pagedModel] })
      );
      expect(refOut.map((r) => r._id)).toEqual([...pagedIds].sort());
      const repOut = await Array.fromAsync(
        repo.iterateModelReplacementRows({ teamId: pagedTeamId, modelIds: [pagedModel] })
      );
      expect(repOut.map((r) => r._id)).toEqual([...pagedIds].sort());
    }, 120_000);

    it('re-validates access and creator scopes on deep-pagination final fetch and survives NO_BACKSLASH_ESCAPES writes', async () => {
      const executor = getOceanBaseExecutor();
      const runWithInterleavedUpdate = async <T>(
        shouldMutate: (compiled: { sql: string; parameters: readonly unknown[] }) => boolean,
        mutate: () => Promise<void>,
        run: () => Promise<T>
      ): Promise<{ result: T; didMutate: boolean }> => {
        let mutated = false;
        const baseExecutor = executor.getExecutor();
        const origExecuteQuery = baseExecutor.executeQuery.bind(baseExecutor);
        const spy = vi
          .spyOn(baseExecutor, 'executeQuery')
          .mockImplementation(async (compiledQuery, queryId) => {
            if (!mutated && shouldMutate(compiledQuery)) {
              mutated = true;
              await mutate();
            }
            return origExecuteQuery(compiledQuery, queryId);
          });
        try {
          const result = await run();
          return { result, didMutate: mutated };
        } finally {
          spy.mockRestore();
        }
      };

      const ownerTmbId = createEntityId();
      const otherTmbId = createEntityId();
      const baseTimeMs = Date.parse('2026-12-01T00:00:00.000Z');

      // 1. access 分片深分页：501 行 + 1,500 授权 ID，第 501 条为本人非授权 API 库；
      // 回表前并发换主并改名，不得返回已脱离访问范围的新行。
      const accessTeamId = createEntityId();
      const accessTargetId = createEntityId();
      const accessRows = Array.from({ length: 500 }, (_, i) => ({
        _id: createEntityId(),
        team_id: accessTeamId,
        tmb_id: ownerTmbId,
        type: DatasetTypeEnum.dataset,
        name: `acc-${i}`,
        update_time: new Date(baseTimeMs + (600 - i) * 1000),
        api_dataset_server_json: null,
        delete_time: null
      }));
      accessRows.push({
        _id: accessTargetId,
        team_id: accessTeamId,
        tmb_id: ownerTmbId,
        type: DatasetTypeEnum.apiDataset,
        name: 'orig-api',
        update_time: new Date(baseTimeMs),
        api_dataset_server_json: JSON.stringify({ baseUrl: 'https://example.com' }) as any,
        delete_time: null
      });
      await executor
        .insertInto(DatasetTableName)
        .values(accessRows as any)
        .execute();
      const grantedIds = Array.from({ length: 1500 }, () => createEntityId());
      const accessCase = await runWithInterleavedUpdate(
        (compiled) =>
          compiled.sql.includes('`avatar`') &&
          compiled.sql.includes('`_id` in') &&
          compiled.parameters.includes(accessTargetId),
        async () => {
          await executor
            .updateTable(DatasetTableName)
            .set({ tmb_id: otherTmbId, name: 'transferred' })
            .where('_id', '=', accessTargetId)
            .execute();
        },
        () =>
          repo.findActivePageForList({
            teamId: accessTeamId,
            access: {
              kind: 'teamOwnerWithoutApiDataset',
              ownerTmbId,
              datasetIds: grantedIds
            },
            parentScope: { kind: 'any' },
            sort: 'updateTimeDesc',
            offset: 500,
            limit: 1
          })
      );
      expect(accessCase.didMutate).toBe(true);
      expect(accessCase.result.list).toEqual([]);

      // 2. creators 分片深分页：501 行 + 1,500 creatorTmbIds；回表前变更创建者，不得返回新行。
      const creatorTeamId = createEntityId();
      const creatorTargetId = createEntityId();
      const creatorRows = Array.from({ length: 500 }, (_, i) => ({
        _id: createEntityId(),
        team_id: creatorTeamId,
        tmb_id: ownerTmbId,
        type: DatasetTypeEnum.dataset,
        name: `crt-${i}`,
        update_time: new Date(baseTimeMs + (600 - i) * 1000),
        delete_time: null
      }));
      creatorRows.push({
        _id: creatorTargetId,
        team_id: creatorTeamId,
        tmb_id: ownerTmbId,
        type: DatasetTypeEnum.dataset,
        name: 'orig-creator',
        update_time: new Date(baseTimeMs),
        delete_time: null
      });
      await executor
        .insertInto(DatasetTableName)
        .values(creatorRows as any)
        .execute();
      const creatorIds = [ownerTmbId, ...Array.from({ length: 1499 }, () => createEntityId())];
      const creatorCase = await runWithInterleavedUpdate(
        (compiled) =>
          compiled.sql.includes('`avatar`') &&
          compiled.sql.includes('`_id` in') &&
          compiled.parameters.includes(creatorTargetId),
        async () => {
          await executor
            .updateTable(DatasetTableName)
            .set({ tmb_id: otherTmbId, name: 'creator-changed' })
            .where('_id', '=', creatorTargetId)
            .execute();
        },
        () =>
          repo.findActivePageForList({
            teamId: creatorTeamId,
            access: { kind: 'all' },
            parentScope: { kind: 'any' },
            creatorTmbIds: creatorIds,
            sort: 'updateTimeDesc',
            offset: 500,
            limit: 1
          })
      );
      expect(creatorCase.didMutate).toBe(true);
      expect(creatorCase.result.list).toEqual([]);

      // 3. NO_BACKSLASH_ESCAPES 同会话写/读/JSON_OVERLAPS/CAS 闭环（零 ERROR 3140 与零反斜杠翻倍）。
      const escTeamId = createEntityId();
      const escModelId = `model\\slash\\${createEntityId()}`;
      const escName = 'ds\\a%b_c!d"e';
      const escIntro = 'intro\\with"quotes';
      const escAvatar = 'https://cdn.example.com/a\\b"c\nd';
      const escExtUrl = 'https://ext.example.com/p\\q"r\ns';
      const escVecLegacy = 'vec\\legacy';
      const escAgentLegacy = 'agent\\legacy';
      const escVlmLegacy = 'vlm\\legacy';
      const updatedAvatar = 'https://cdn.example.com/updated\\x"y\nz';
      const updatedExtUrl = 'https://ext.example.com/updated\\1"2\n3';
      await executor.connection().execute(async (conn) => {
        const [{ mode: originalMode }] = (
          await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn)
        ).rows;
        await sql
          .raw(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`)
          .execute(conn);
        try {
          const singleRuntime = new DbRuntime({
            dialect: 'oceanbase',
            mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
            oceanBaseExecutorResolver: ({ nativeTx }) => nativeTx ?? conn,
            transactionRunner: async ({ execute }) => execute(conn)
          });
          const escRepo = new OceanBaseDatasetRepository(singleRuntime);
          const managedTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: conn
          });
          try {
            const tx = managedTx.session;
            const created = await escRepo.create({
              data: {
                teamId: escTeamId,
                tmbId: ownerTmbId,
                name: escName,
                intro: escIntro,
                avatar: escAvatar,
                externalReadUrl: escExtUrl,
                vectorModel: escVecLegacy,
                agentModel: escAgentLegacy,
                vlmModel: escVlmLegacy,
                agentModelId: escModelId,
                modelIssues: [{ modelId: escModelId, slot: 'agent', status: 'invalid' }],
                chunkSettings: { imageIndex: true }
              },
              tx
            });
            const plainCreated = await escRepo.create({
              data: {
                teamId: escTeamId,
                tmbId: ownerTmbId,
                name: 'plain-model-ds',
                vectorModelId: 'Plain'
              },
              tx
            });
            const emptyCreated = await escRepo.create({
              data: {
                teamId: escTeamId,
                tmbId: ownerTmbId,
                name: 'empty-model-ds',
                agentModelId: ''
              },
              tx
            });
            const reloaded = await escRepo.findById({ id: created._id, teamId: escTeamId, tx });
            expect(reloaded?.name).toBe(escName);
            expect(reloaded?.intro).toBe(escIntro);
            expect(reloaded?.avatar).toBe(escAvatar);
            expect(reloaded?.externalReadUrl).toBe(escExtUrl);
            expect(reloaded?.vectorModel).toBe(escVecLegacy);
            expect(reloaded?.agentModel).toBe(escAgentLegacy);
            expect(reloaded?.vlmModel).toBe(escVlmLegacy);
            expect(reloaded?.agentModelId).toBe(escModelId);
            expect(
              await escRepo.updateConfigById({
                id: created._id,
                data: { avatar: updatedAvatar, externalReadUrl: updatedExtUrl },
                tx
              })
            ).toBe(true);
            const reloadedAfterUpdate = await escRepo.findById({
              id: created._id,
              teamId: escTeamId,
              tx
            });
            expect(reloadedAfterUpdate?.avatar).toBe(updatedAvatar);
            expect(reloadedAfterUpdate?.externalReadUrl).toBe(updatedExtUrl);
            const refsSlash = await Array.fromAsync(
              escRepo.iterateModelReferences({ teamId: escTeamId, modelIds: [escModelId], tx })
            );
            expect(refsSlash.map((r) => r._id)).toEqual([created._id]);
            const refsEmptySlashMixed = await Array.fromAsync(
              escRepo.iterateModelReferences({
                teamId: escTeamId,
                modelIds: ['', escModelId, 'plain'],
                tx
              })
            );
            expect(refsEmptySlashMixed.map((r) => r._id).sort()).toEqual(
              [created._id, plainCreated._id, emptyCreated._id].sort()
            );
            const refsPlainSpace = await Array.fromAsync(
              escRepo.iterateModelReferences({ teamId: escTeamId, modelIds: ['plain '], tx })
            );
            expect(refsPlainSpace).toEqual([]);
            const replSlash = await Array.fromAsync(
              escRepo.iterateModelReplacementRows({
                teamId: escTeamId,
                modelIds: [escModelId],
                tx
              })
            );
            expect(replSlash.map((r) => r._id)).toEqual([created._id]);
            const replPlainSpace = await Array.fromAsync(
              escRepo.iterateModelReplacementRows({ teamId: escTeamId, modelIds: ['plain '], tx })
            );
            expect(replPlainSpace).toEqual([]);
            const scanAllSlash = await escRepo.findModelIssueScanPage({
              teamId: escTeamId,
              modelIds: [escModelId],
              existingOnly: false,
              limit: 10
            });
            expect(scanAllSlash.map((r) => r._id)).toEqual([created._id]);
            const scanAllPlain = await escRepo.findModelIssueScanPage({
              teamId: escTeamId,
              modelIds: ['plain'],
              existingOnly: false,
              limit: 10
            });
            expect(scanAllPlain.map((r) => r._id)).toEqual([plainCreated._id]);
            const scanAllPlainSpace = await escRepo.findModelIssueScanPage({
              teamId: escTeamId,
              modelIds: ['plain '],
              existingOnly: false,
              limit: 10
            });
            expect(scanAllPlainSpace).toEqual([]);
            const likePage = await escRepo.findActivePageForList({
              teamId: escTeamId,
              access: { kind: 'all' },
              parentScope: { kind: 'any' },
              searchKey: 'ds\\a%b_c!d',
              offset: 0,
              limit: 10,
              tx
            });
            expect(likePage.list.map((r) => r._id)).toEqual([created._id]);
            const issueRows = await escRepo.findModelIssueScanPage({
              teamId: escTeamId,
              modelIds: [escModelId],
              existingOnly: true,
              limit: 10
            });
            expect(issueRows.map((r) => r._id)).toEqual([created._id]);
            expect(issueRows[0]?.modelIssues).toEqual([
              { modelId: escModelId, slot: 'agent', status: 'invalid' }
            ]);
            const nextModelId = `model\\next\\${createEntityId()}`;
            const swapped = await escRepo.updateLanguageModelReferences({
              teamId: escTeamId,
              datasetId: created._id,
              expected: {
                agentModelId: { kind: 'string', value: escModelId },
                vlmModelId: { kind: 'missing' }
              },
              next: { agentModelId: nextModelId },
              tx
            });
            expect(swapped).toBe(true);
            expect(
              (await escRepo.findById({ id: created._id, teamId: escTeamId, tx }))?.agentModelId
            ).toBe(nextModelId);
          } finally {
            managedTx.dispose('committed');
          }
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
        }
      });
    }, 120_000);
  }
);

describe('OceanBaseDatasetRepository unit regressions (budgeted single-snapshot reads)', () => {
  it('enforces name/parent predicates on the final row fetch when accessDatasetIds exceeds param budget', async () => {
    const teamId = createEntityId();
    const targetParent = createEntityId();
    const staleId = createEntityId();
    const matchId = createEntityId();
    const accessIds = [staleId, matchId];
    while (accessIds.length < DEFAULT_OCEANBASE_MAX_BIND_PARAMS) {
      accessIds.push(createEntityId());
    }
    const mockOb = createMockOceanBaseKysely((query) => {
      if (query.sql.toLowerCase().includes('from `datasets`')) {
        const hasMatchInChunk = query.parameters.includes(matchId);
        if (/\bcount\s*\(\s*\*\s*\)/i.test(query.sql)) {
          return { rows: [{ cnt: hasMatchInChunk ? '1' : '0' }] };
        }
        const rows = [];
        if (query.parameters.includes(staleId)) {
          // 模拟候选读取与回表之间 staleId 已改名并迁出 targetParent。
          rows.push({
            _id: staleId,
            parent_id: createEntityId(),
            team_id: teamId,
            tmb_id: createEntityId(),
            avatar: '',
            name: 'renamed-v2',
            intro: '',
            type: DatasetTypeEnum.dataset,
            vector_model_id: null,
            agent_model_id: null,
            vlm_model_id: null,
            vector_model: null,
            agent_model: null,
            vlm_model: null,
            inherit_permission: 1,
            create_time: new Date(),
            update_time: new Date(),
            api_dataset_server_json: null
          });
        }
        if (hasMatchInChunk) {
          rows.push({
            _id: matchId,
            parent_id: targetParent,
            team_id: teamId,
            tmb_id: createEntityId(),
            avatar: '',
            name: 'target-v1',
            intro: '',
            type: DatasetTypeEnum.dataset,
            vector_model_id: null,
            agent_model_id: null,
            vlm_model_id: null,
            vector_model: null,
            agent_model: null,
            vlm_model: null,
            inherit_permission: 1,
            create_time: new Date(),
            update_time: new Date(),
            api_dataset_server_json: null
          });
        }
        return { rows };
      }
      return { rows: [] };
    });
    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      transactionRunner: async ({ execute }) => execute(mockOb.db)
    });
    const obRepo = new OceanBaseDatasetRepository(runtime);
    const page = await obRepo.findActivePageForList({
      teamId,
      access: { kind: 'ids', datasetIds: accessIds },
      parentScope: { kind: 'exact', parentId: targetParent },
      searchKey: 'target',
      offset: 0,
      limit: 10
    });
    expect(page.total).toBe(1);
    expect(page.list.map((r) => r._id)).toEqual([matchId]);
    expect(
      mockOb.queries.every((q) => q.parameters.length <= DEFAULT_OCEANBASE_MAX_BIND_PARAMS)
    ).toBe(true);
    expect(mockOb.queries.some((q) => q.sql.includes('parent_id') && /\blike\b/i.test(q.sql))).toBe(
      true
    );
  });
});

describe.each(backends)('DatasetTrainingCommitLockRepoToken contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('reuses existsActive identically across engines, binds OceanBase-only commit lock, and uses PRIMARY index', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const now = new Date('2026-12-22T00:00:00.000Z');
    const datasetRepo = injectRepo(DatasetRepoToken);
    const active = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 'active-gate',
        intro: ''
      }
    });
    const rebuilding = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 'rebuilding-gate',
        intro: ''
      }
    });
    const deleted = await datasetRepo.create({
      data: {
        teamId,
        tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: 'deleted-gate',
        intro: ''
      }
    });
    await datasetRepo.markDeleted({ teamId, datasetIds: [deleted._id] });

    // 双引擎共用 existsActive 主库判断：未命中、跨团队、已删除或非法 ID 均返回 false，外方言 tx 抛错。
    expect(await datasetRepo.existsActive({ id: active._id, teamId, useReadReplica: false })).toBe(
      true
    );
    expect(
      await datasetRepo.existsActive({ id: rebuilding._id, teamId, useReadReplica: false })
    ).toBe(true);
    expect(await datasetRepo.existsActive({ id: deleted._id, teamId, useReadReplica: false })).toBe(
      false
    );
    expect(
      await datasetRepo.existsActive({ id: active._id, teamId: otherTeamId, useReadReplica: false })
    ).toBe(false);
    expect(
      await datasetRepo.existsActive({ id: createEntityId(), teamId, useReadReplica: false })
    ).toBe(false);
    expect(
      await datasetRepo.existsActive({ id: active._id, teamId: 'bad', useReadReplica: false })
    ).toBe(false);

    const foreignTx = createManagedDbSession({
      dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        datasetRepo.existsActive({
          id: active._id,
          teamId: 'bad',
          useReadReplica: false,
          tx: foreignTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignTx.dispose('aborted');
    }

    const commitLockBinding = resolveRepoInstance(DatasetTrainingCommitLockRepoToken);
    if (backend.dialect === 'mongo') {
      expect(commitLockBinding.lock).toBeUndefined();
      return;
    }

    const commitLock = commitLockBinding.lock;
    expect(commitLock).toBe(resolveRepoInstance(DatasetRepoToken));
    if (!commitLock) throw new Error('Expected OceanBase dataset commit lock');

    const executor = getOceanBaseExecutor<DatasetDatabase>({
      datasource: 'main',
      useReadReplica: false
    });
    await executor
      .updateTable(DatasetTableName)
      .set({
        rebuild_task_run_id: Buffer.from(createEntityId(), 'utf8'),
        rebuild_task_json: JSON.stringify({ kind: 'embedding' })
      })
      .where('_id', '=', rebuilding._id)
      .execute();

    expect(await commitLock.lockForTrainingCommit({ teamId, datasetId: active._id })).toBe(true);
    expect(await commitLock.lockForTrainingCommit({ teamId, datasetId: rebuilding._id })).toBe(
      true
    );
    expect(await commitLock.lockForTrainingCommit({ teamId, datasetId: deleted._id })).toBe(false);
    expect(
      await commitLock.lockForTrainingCommit({ teamId: otherTeamId, datasetId: active._id })
    ).toBe(false);
    expect(await commitLock.lockForTrainingCommit({ teamId: 'bad', datasetId: active._id })).toBe(
      false
    );

    const wrongTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        commitLock.lockForTrainingCommit({
          teamId: 'bad',
          datasetId: active._id,
          tx: wrongTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      wrongTx.dispose('aborted');
    }

    // 铺同租户非命中 + 多租户噪声并 ANALYZE TABLE，校验两条 SQL 均精确命中 PRIMARY 且无全扫。
    const noiseRows: Array<Insertable<DatasetDatabase[typeof DatasetTableName]>> = [];
    for (let i = 0; i < 450; i += 1) {
      const id = createEntityId();
      const rowTeamId = i < 150 ? teamId : createEntityId();
      noiseRows.push({
        _id: id,
        parent_id: null,
        ancestor_ids_json: JSON.stringify([]),
        user_id: null,
        team_id: rowTeamId,
        tmb_id: tmbId,
        type: DatasetTypeEnum.dataset,
        avatar: '',
        name: `noise-${i}`,
        intro: '',
        create_time: now,
        update_time: now,
        vector_model: null,
        vector_model_id: null,
        agent_model: null,
        agent_model_id: null,
        vlm_model: null,
        vlm_model_id: null,
        model_issues_json: null,
        website_config_json: null,
        website_rebuild_pending: null,
        chunk_settings_json: null,
        sangfor_file_parse_config_json: null,
        inherit_permission: 1,
        collection_permission_enabled: 0,
        collection_permission_task_enable: null,
        collection_permission_task_run_id: null,
        collection_permission_task_step: null,
        collection_permission_task_json: null,
        collection_permission_task_updated_at: null,
        collection_permission_version: 0,
        rebuild_task_json: null,
        rebuild_task_run_id: null,
        rebuild_task_step: null,
        rebuild_task_updated_at: null,
        sync_scope_version: 0,
        vector_data_json: null,
        api_dataset_server_json: null,
        delete_time: i % 5 === 0 ? now : null,
        auto_sync: null,
        next_sync_at: null,
        sync_all: 0,
        external_read_url: null,
        default_permission: null,
        api_server_json: null,
        feishu_server_json: null,
        yuque_server_json: null,
        dingtalk_server_json: null
      });
    }
    for (let offset = 0; offset < noiseRows.length; offset += 150) {
      await executor
        .insertInto(DatasetTableName)
        .values(noiseRows.slice(offset, offset + 150))
        .execute();
    }
    await sql.raw(`ANALYZE TABLE \`${DatasetTableName}\``).execute(executor);

    const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
      executor,
      repoToken: DatasetRepoToken
    });
    const readPlans = await assertOceanBaseExplainEntries({
      captured: await captureNonTx(() =>
        datasetRepo.existsActive({ id: active._id, teamId, useReadReplica: false })
      ),
      explainQueries,
      rules: [
        {
          sqlPrefix: 'select',
          scans: [{ table: DatasetTableName, index: 'PRIMARY' }],
          label: 'existsActive'
        }
      ],
      label: 'existsActive'
    });
    for (const entry of readPlans) {
      expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
    }
    const lockPlans = await assertOceanBaseExplainEntries({
      captured: await captureRolledBackTx((tx) =>
        commitLock.lockForTrainingCommit({ teamId, datasetId: active._id, tx })
      ),
      explainQueries,
      rules: [
        {
          sqlPrefix: 'update',
          scans: [{ table: DatasetTableName, index: 'PRIMARY' }],
          label: 'lockForTrainingCommit'
        }
      ],
      label: 'lockForTrainingCommit'
    });
    for (const entry of lockPlans) {
      expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
    }
  });
});
