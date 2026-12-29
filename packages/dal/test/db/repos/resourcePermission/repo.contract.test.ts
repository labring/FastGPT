import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import {
  extractOceanBaseDuplicateKeyName,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import {
  ResourcePermissionCollectionName,
  resourcePermissionMongoCollection,
  type ResourcePermissionMongoDoc
} from '../../../../db/repos/resourcePermission/mongo/schema';
import {
  RESOURCE_PERMISSION_OCEANBASE_DDL,
  ResourcePermissionTableName,
  type ResourcePermissionDatabase
} from '../../../../db/repos/resourcePermission/oceanbase/table';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { ResourcePermissionValueWriteSchema } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ManagePermissionVal,
  ManageRoleVal,
  NullRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';

const legacyResourcePermissionIndexes = [
  { key: { resourceType: 1, teamId: 1 } },
  {
    key: { resourceType: 1, teamId: 1, resourceId: 1, groupId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { groupId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceId: 1, orgId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { orgId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceId: 1, tmbId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { tmbId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceId: 1 },
    options: { partialFilterExpression: { resourceId: { $exists: true } } }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceName: 1, groupId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { groupId: { $exists: true }, resourceName: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceName: 1, orgId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { orgId: { $exists: true }, resourceName: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceName: 1, tmbId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { tmbId: { $exists: true }, resourceName: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, resourceName: 1 },
    options: { partialFilterExpression: { resourceName: { $exists: true } } }
  },
  {
    key: { resourceType: 1, teamId: 1, tmbId: 1, resourceId: 1 },
    options: {
      partialFilterExpression: { tmbId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, groupId: 1, resourceId: 1 },
    options: {
      partialFilterExpression: { groupId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, orgId: 1, resourceId: 1 },
    options: {
      partialFilterExpression: { orgId: { $exists: true }, resourceId: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, tmbId: 1, resourceName: 1 },
    options: {
      partialFilterExpression: { tmbId: { $exists: true }, resourceName: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, groupId: 1, resourceName: 1 },
    options: {
      partialFilterExpression: { groupId: { $exists: true }, resourceName: { $exists: true } }
    }
  },
  {
    key: { resourceType: 1, teamId: 1, orgId: 1, resourceName: 1 },
    options: {
      partialFilterExpression: { orgId: { $exists: true }, resourceName: { $exists: true } }
    }
  }
] as const;

describe.each(
  createContractBackends({
    mongoCollections: [resourcePermissionMongoCollection],
    oceanBaseTables: [ResourcePermissionTableName],
    oceanBaseDdls: [RESOURCE_PERMISSION_OCEANBASE_DDL]
  })
)('ResourcePermissionRepository contract (%s backend)', (backend) => {
  const repo = injectRepo(ResourcePermissionRepoToken);
  let ctx: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('probes collection ACLs even when strict handover cannot resolve a historical reference', async () => {
    if (backend.dialect !== 'mongo') return;
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const id = new Types.ObjectId();
    const resourceType = PerResourceTypeEnum.collection;
    expect(await repo.existsCollectionCollaboratorAcl?.({ teamId, tmbId })).toBe(false);
    await ctx.insertRawRow({
      table: ResourcePermissionCollectionName,
      row: {
        _id: id,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        resourceType,
        resourceId: 'invalid',
        permission: ReadRoleVal
      }
    });
    expect(await repo.existsCollectionCollaboratorAcl?.({ teamId, tmbId })).toBe(true);
    const foreign = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });
    try {
      for (const member of [tmbId, 'invalid']) {
        await expect(
          repo.existsCollectionCollaboratorAcl!({ teamId, tmbId: member, tx: foreign.session })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      }
    } finally {
      await foreign.dispose('aborted');
    }
    const plan = await captureAndExplainMongoQuery({
      model: getDbRuntime('mongo').bindMongoModel<
        ResourcePermissionMongoDoc,
        Model<ResourcePermissionMongoDoc>
      >(resourcePermissionMongoCollection),
      method: 'findOne',
      run: () => repo.existsCollectionCollaboratorAcl!({ teamId, tmbId })
    });
    expect(plan.explain.hasCollscan).toBe(false);
    expect(plan.explain.hasSort).toBe(false);
    expect(
      plan.explain.usesIndex('fg_rp_collection_tmb_page') ||
        plan.explain.usesIndex('resourceType_1_teamId_1_tmbId_1_resourceId_1')
    ).toBe(true);

    expect(await repo.existsCollectionCollaboratorAcl?.({ teamId, tmbId: 'invalid' })).toBe(false);
    expect(await repo.existsCollectionCollaboratorAcl?.({ teamId: 'invalid', tmbId })).toBe(false);
    await expect(
      repo.findCollaboratorResourcePage({
        teamId,
        collaborator: { tmbId },
        resourceType,
        limit: 10,
        onRowError: 'strict'
      })
    ).rejects.toMatchObject({ recordId: String(id) });
  });

  it('validates the ACL read session before short-circuiting empty or invalid handover filters', async () => {
    if (backend.dialect !== 'mongo') return;
    const query = {
      teamId: createEntityId(),
      tmbIds: [createEntityId()],
      onRowError: 'strict' as const
    };
    await repo.upsertCollaborator({
      teamId: query.teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: createEntityId(),
      collaborator: { tmbId: query.tmbIds[0] },
      permission: ReadRoleVal
    });
    const foreign = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });
    try {
      for (const params of [
        query,
        { ...query, teamId: 'invalid' },
        { ...query, tmbIds: [] },
        { ...query, tmbIds: ['invalid'] },
        { ...query, resourceTypes: [] },
        { ...query, resourceIds: [] },
        { ...query, resourceIds: ['invalid'] }
      ]) {
        await expect(repo.listByTeamAndTmbs(params)).resolves.toHaveLength(
          params === query ? 1 : 0
        );
        await expect(
          repo.listByTeamAndTmbs({ ...params, tx: foreign.session })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      }
    } finally {
      await foreign.dispose('aborted');
    }
  });

  it('upserts, finds, lists, filters collaborators, and respects team isolation and invalid IDs', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const appId = createEntityId();
    const otherAppId = createEntityId();
    const tmbId = createEntityId();
    const groupId = createEntityId();
    const orgId = createEntityId();

    // 写入资源级与团队级（含大小写归一化与 upsert 覆盖）
    await repo.upsertCollaborator({
      teamId: teamId.toUpperCase(),
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId.toUpperCase(),
      collaborator: { tmbId: tmbId.toUpperCase() },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      collaborator: { tmbId },
      permission: WriteRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      collaborator: { groupId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: otherAppId,
      collaborator: { orgId },
      permission: ManageRoleVal
    });
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      collaborator: { tmbId },
      permission: OwnerRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId },
      permission: ManagePermissionVal
    });

    // findPermission 点读与非法 ID
    expect(
      await repo.findPermission({
        teamId: teamId.toUpperCase(),
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId.toUpperCase(),
        collaborator: { tmbId: tmbId.toUpperCase() }
      })
    ).toBe(WriteRoleVal);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId }
      })
    ).toBe(ManagePermissionVal);
    expect(
      await repo.findPermission({
        teamId: 'not-an-id',
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        collaborator: { tmbId }
      })
    ).toBeNull();
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: 'not-an-id',
        collaborator: { tmbId }
      })
    ).toBeNull();
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        collaborator: { groupId: 'undefined' }
      })
    ).toBeNull();

    // findByResource 严守团队隔离且返回 DTO 与 CollaboratorItemType 结构兼容
    const appRows = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      useReadReplica: true
    });
    expect(appRows).toHaveLength(2);
    expect(appRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ teamId, resourceId: appId, tmbId, permission: WriteRoleVal }),
        expect.objectContaining({ teamId, resourceId: appId, groupId, permission: ReadRoleVal })
      ])
    );
    expect('groupId' in appRows.find((r) => r.tmbId === tmbId)!).toBe(false);

    // findByTeam 返回当前团队带 resourceId 的全部资源行
    const teamApps = await repo.findByTeam({
      teamId,
      resourceType: PerResourceTypeEnum.app
    });
    expect(teamApps).toHaveLength(3);

    // findByResourceIds 仅返回目标集合且忽略重复/非法 ID
    const byIds = await repo.findByResourceIds({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [appId, appId.toUpperCase(), 'bad-id']
    });
    expect(byIds).toHaveLength(2);
    expect(
      await repo.findByResourceIds({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceIds: []
      })
    ).toEqual([]);

    // findByResourceIdsAndCollaborators 窄投影（不含 _id / teamId）
    const narrow = await repo.findByResourceIdsAndCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [appId, otherAppId],
      collaborators: [{ tmbId }, { groupId: 'undefined' }]
    });
    expect(narrow).toEqual([{ resourceId: appId, tmbId, permission: WriteRoleVal }]);
    expect(Object.keys(narrow[0] ?? {}).sort()).toEqual(['permission', 'resourceId', 'tmbId']);

    // findByCollaborators 支持非法 ID 静默过滤与资源 ID 收窄
    expect(
      await repo.findByCollaborators({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborators: [{ groupId: 'undefined' }]
      })
    ).toEqual([]);
    const byTeamClb = await repo.findByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborators: [{ tmbId }, { orgId }]
    });
    expect(byTeamClb).toHaveLength(1);
    const scopedByClb = await repo.findByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: otherAppId,
      collaborators: [{ tmbId }, { orgId }]
    });
    expect(scopedByClb).toHaveLength(1);
    expect(scopedByClb[0]).toMatchObject({
      resourceId: otherAppId,
      orgId,
      permission: ManageRoleVal
    });

    // listByTeamAndTmbs & listOrgRowsByTeam
    const byTmbs = await repo.listByTeamAndTmbs({
      teamId,
      tmbIds: [tmbId],
      resourceTypes: [PerResourceTypeEnum.app, PerResourceTypeEnum.team]
    });
    expect(byTmbs).toHaveLength(2);
    const byTmbsScoped = await repo.listByTeamAndTmbs({
      teamId,
      tmbIds: [tmbId],
      resourceTypes: [PerResourceTypeEnum.app],
      resourceIds: [appId]
    });
    expect(byTmbsScoped).toHaveLength(1);
    const orgRows = await repo.listOrgRowsByTeam({ teamId });
    expect(orgRows).toHaveLength(1);
    expect(orgRows[0]).toMatchObject({
      resourceId: otherAppId,
      orgId,
      permission: ManageRoleVal
    });
  });

  it('queries distinct resource IDs and bitmask candidates with any/all modes and guard checks', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const groupId = createEntityId();
    const orgId = createEntityId();
    const ownerColId = createEntityId();
    const groupColId = createEntityId();
    const orgColId = createEntityId();
    const deniedColId = createEntityId();
    const otherTeamColId = createEntityId();
    const readableRoleMask = ReadRoleVal | WriteRoleVal | ManageRoleVal;

    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: [
        { resourceId: ownerColId, collaborators: [{ tmbId, permission: OwnerRoleVal }] },
        { resourceId: groupColId, collaborators: [{ groupId, permission: ReadRoleVal }] },
        {
          resourceId: orgColId,
          collaborators: [{ orgId, permission: ReadRoleVal | WriteRoleVal }]
        },
        { resourceId: deniedColId, collaborators: [{ tmbId, permission: NullRoleVal }] }
      ]
    });
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: otherTeamColId,
      collaborator: { tmbId },
      permission: ReadRoleVal
    });

    const bitQuery = {
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: [ownerColId, groupColId, groupColId, orgColId, deniedColId, otherTeamColId],
      tmbId,
      groupIds: [groupId, groupId],
      orgIds: [orgId],
      permissionMask: readableRoleMask
    };

    const rows = await repo.findByResourceIdsWithAnyPermissionBits(bitQuery);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.resourceId))).toEqual(
      new Set([ownerColId, groupColId, orgColId])
    );

    const distinctIds = await repo.findDistinctResourceIdsWithAnyPermissionBits(bitQuery);
    expect(new Set(distinctIds)).toEqual(new Set([ownerColId, groupColId, orgColId]));

    // distinct by collaborators: 无掩码 / any / all
    const allTmbIds = await repo.findDistinctResourceIdsByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      tmbId
    });
    expect(new Set(allTmbIds)).toEqual(new Set([ownerColId, deniedColId]));

    const allBitsMatched = await repo.findDistinctResourceIdsByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      orgIds: [orgId],
      roleMask: ReadRoleVal | WriteRoleVal,
      bitMatchMode: 'all'
    });
    expect(allBitsMatched).toEqual([orgColId]);

    const groupAllBitsUnmatched = await repo.findDistinctResourceIdsByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      groupIds: [groupId],
      roleMask: ReadRoleVal | WriteRoleVal,
      bitMatchMode: 'all'
    });
    expect(groupAllBitsUnmatched).toEqual([]);

    // 空输入与非法位掩码守卫
    expect(
      await repo.findByResourceIdsWithAnyPermissionBits({ ...bitQuery, resourceIds: [] })
    ).toEqual([]);
    expect(
      await repo.findDistinctResourceIdsWithAnyPermissionBits({ ...bitQuery, resourceIds: [] })
    ).toEqual([]);
    await expect(
      repo.findByResourceIdsWithAnyPermissionBits({ ...bitQuery, permissionMask: 0 })
    ).rejects.toThrow('Permission mask');
    await expect(
      repo.findDistinctResourceIdsWithAnyPermissionBits({ ...bitQuery, permissionMask: -1 })
    ).rejects.toThrow('Permission mask');
    await expect(
      repo.findDistinctResourceIdsByCollaborators({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        tmbId,
        roleMask: 0,
        bitMatchMode: 'any'
      })
    ).rejects.toThrow('Permission mask');
  });

  it('paginates collaborator resources stably across in-place deletions', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const colIds = Array.from({ length: 5 }, () => createEntityId());

    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: colIds.map((resourceId) => ({
        resourceId,
        collaborators: [{ tmbId, permission: ReadRoleVal }]
      }))
    });

    const visited: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      pages += 1;
      const page = await repo.findCollaboratorResourcePage({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.collection,
        afterId: cursor,
        limit: 2
      });
      visited.push(...page.items.map((item) => item.resourceId));
      if (page.items[1]) {
        await repo.deleteCollaborator({
          teamId,
          collaborator: { tmbId },
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: [page.items[1].resourceId]
        });
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    expect(pages).toBe(3);
    expect(visited).toEqual(colIds);
  });

  it('inserts, batch-upserts across >1000 chunk boundaries, maps duplicate conflicts, and deletes with strict scoping', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const ownerId = createEntityId();
    const otherOwnerId = createEntityId();
    const existingId = createEntityId();
    const dupResourceId = createEntityId();
    const otherTeamResourceId = createEntityId();
    const batchIds = Array.from({ length: 1001 }, () => createEntityId());

    // 空列表 / 空协作者 no-op
    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: []
    });
    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: [{ resourceId: existingId, collaborators: [] }]
    });
    expect(
      await repo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: existingId
      })
    ).toEqual([]);

    // 重复输入按最后一份快照归一，且跨越 1000 行分片边界
    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: [
        {
          resourceId: dupResourceId,
          collaborators: [{ tmbId: ownerId, permission: ReadRoleVal }]
        },
        {
          resourceId: dupResourceId,
          collaborators: [{ tmbId: otherOwnerId, permission: OwnerRoleVal }]
        },
        ...batchIds.map((resourceId) => ({
          resourceId,
          collaborators: [{ tmbId: ownerId, permission: ReadRoleVal }]
        }))
      ]
    });

    const dupRows = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: dupResourceId
    });
    expect(dupRows).toEqual([
      expect.objectContaining({ tmbId: otherOwnerId, permission: OwnerRoleVal })
    ]);

    if (backend.dialect === 'mongo') {
      const query = {
        teamId,
        tmbIds: [ownerId],
        resourceTypes: [PerResourceTypeEnum.collection]
      };
      const model = getDbRuntime('mongo').bindMongoModel<
        ResourcePermissionMongoDoc,
        Model<ResourcePermissionMongoDoc>
      >(resourcePermissionMongoCollection);
      const plan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByTeamAndTmbs({ ...query, resourceIds: [batchIds[0]], onRowError: 'strict' })
      });
      expect(plan.explain.hasCollscan).toBe(false);
      expect(plan.explain.hasStage('IXSCAN')).toBe(true);

      // 追加首片重复项，若只在单片内去重就会多读一行。
      const resourceIds = [...batchIds, batchIds[0].toUpperCase(), 'invalid'];
      const rows = await repo.listByTeamAndTmbs({ ...query, resourceIds, onRowError: 'strict' });
      expect(rows.map((row) => row.resourceId).sort()).toEqual([...batchIds].sort());

      // 只损坏第二片，下一步批量 upsert 会重新写入权限值。
      const tail = rows.find((row) => row.resourceId === batchIds[1000])!;
      await model.collection.updateOne(
        { _id: new Types.ObjectId(tail._id) },
        { $unset: { permission: '' } }
      );
      for (const scope of [query, { ...query, resourceIds }]) {
        await expect(
          repo.listByTeamAndTmbs({ ...scope, onRowError: 'strict' })
        ).rejects.toMatchObject({
          table: ResourcePermissionCollectionName,
          recordId: tail._id
        });
        const valid = await repo.listByTeamAndTmbs(scope);
        expect(valid.map((row) => row.resourceId).sort()).toEqual(batchIds.slice(0, 1000).sort());
      }
    }

    // 唯一键冲突映射为 DbUniqueConflictError
    await expect(
      repo.insertResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resources: [
          {
            resourceId: dupResourceId,
            collaborators: [{ tmbId: otherOwnerId, permission: ReadRoleVal }]
          }
        ]
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // upsertResourceCollaborators 跨 1000 分片更新并新增，同时支持跨团队隔离与单主体校验
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: otherTeamResourceId,
      collaborator: { tmbId: ownerId },
      permission: OwnerRoleVal
    });
    await runInTransaction(
      async (tx) => {
        await repo.upsertResourceCollaborators({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          entries: [
            {
              resourceId: existingId,
              collaborator: { tmbId: ownerId },
              permission: OwnerRoleVal
            },
            ...batchIds.map((resourceId) => ({
              resourceId,
              collaborator: { tmbId: ownerId },
              permission: OwnerRoleVal
            }))
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: existingId,
        collaborator: { tmbId: ownerId }
      })
    ).toBe(OwnerRoleVal);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: batchIds[1000],
        collaborator: { tmbId: ownerId }
      })
    ).toBe(OwnerRoleVal);

    // 游标不重复返回上一页，分批删除只消费限定条数（双后端契约 + 边界校验）。
    const pageScope = {
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: createEntityId()
    };
    await repo.upsertResourceCollaborators({
      ...pageScope,
      entries: [1, 2, 3].map(() => ({
        resourceId: pageScope.resourceId,
        collaborator: { tmbId: createEntityId() },
        permission: OwnerRoleVal
      }))
    });
    const firstPage = await repo.listResourcePage({
      ...pageScope,
      teamId: pageScope.teamId.toUpperCase(),
      resourceId: pageScope.resourceId.toUpperCase(),
      limit: 2
    });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).toBe(firstPage.items[1]._id);
    const lastPage = await repo.listResourcePage({
      ...pageScope,
      afterId: firstPage.nextCursor!.toUpperCase(),
      limit: 2
    });
    expect(lastPage.items).toHaveLength(1);
    expect(lastPage.nextCursor).toBeUndefined();
    expect(Object.hasOwn(lastPage, 'nextCursor')).toBe(false);
    const pagedIds = [...firstPage.items, ...lastPage.items].map((row) => row._id);
    expect(pagedIds).toEqual([...new Set(pagedIds)].sort());

    // dataset 类型分页 + 非法 ID / 游标 / limit 边界
    const datasetPageScope = {
      teamId,
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: createEntityId()
    };
    await repo.upsertResourceCollaborators({
      ...datasetPageScope,
      entries: [1, 2, 3].map(() => ({
        resourceId: datasetPageScope.resourceId,
        collaborator: { tmbId: createEntityId() },
        permission: ReadRoleVal
      }))
    });
    const datasetFirst = await repo.listResourcePage({ ...datasetPageScope, limit: 2 });
    expect(datasetFirst.items).toHaveLength(2);
    expect(datasetFirst.nextCursor).toBe(datasetFirst.items[1]._id);
    const datasetLast = await repo.listResourcePage({
      ...datasetPageScope,
      afterId: datasetFirst.nextCursor,
      limit: 2
    });
    expect(datasetLast.items).toHaveLength(1);
    expect(Object.hasOwn(datasetLast, 'nextCursor')).toBe(false);
    expect(
      await repo.deleteByResources({
        ...datasetPageScope,
        resourceIds: [datasetPageScope.resourceId]
      })
    ).toBe(3);
    expect(
      await repo.listResourcePage({
        ...pageScope,
        resourceId: 'bad-id',
        afterId: 'bad-cursor',
        limit: 2
      })
    ).toEqual({ items: [] });
    expect(
      await repo.listResourcePage({
        ...pageScope,
        teamId: 'bad-team',
        afterId: 'bad-cursor',
        limit: 2
      })
    ).toEqual({ items: [] });
    await expect(
      repo.listResourcePage({ ...pageScope, afterId: 'bad-cursor', limit: 2 })
    ).rejects.toThrow(RangeError);

    const deleteBatch = { ...pageScope, resourceIds: [pageScope.resourceId], limit: 2 };
    expect(await repo.deleteByResources(deleteBatch)).toBe(2);
    expect(await repo.findByResource(pageScope)).toHaveLength(1);
    expect(await repo.deleteByResources(deleteBatch)).toBe(1);
    expect(await repo.findByResource(pageScope)).toEqual([]);
    expect(await repo.deleteByResources(deleteBatch)).toBe(0);
    // 多资源 IN + limit 分批删除只删除至多 limit 条且不影响其他团队
    const extraDeleteResId = createEntityId();
    await repo.upsertResourceCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      entries: [
        {
          resourceId: pageScope.resourceId,
          collaborator: { tmbId: createEntityId() },
          permission: ReadRoleVal
        },
        {
          resourceId: extraDeleteResId,
          collaborator: { tmbId: createEntityId() },
          permission: ReadRoleVal
        },
        {
          resourceId: extraDeleteResId,
          collaborator: { tmbId: createEntityId() },
          permission: WriteRoleVal
        }
      ]
    });
    expect(
      await repo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [pageScope.resourceId, extraDeleteResId],
        limit: 2
      })
    ).toBe(2);
    expect(
      await repo.findByResourceIds({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [pageScope.resourceId, extraDeleteResId]
      })
    ).toHaveLength(1);
    expect(
      await repo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [pageScope.resourceId, extraDeleteResId],
        limit: 2
      })
    ).toBe(1);
    // 非法 limit / 超 1000 资源分片边界；空输入 / 非法团队早退返回 0
    for (const invalidLimit of [0, -1, 1.5, 10_001]) {
      await expect(
        repo.deleteByResources({
          ...pageScope,
          resourceIds: [pageScope.resourceId],
          limit: invalidLimit
        })
      ).rejects.toThrow('Invalid deletion page size');
    }
    await expect(
      repo.deleteByResources({
        ...pageScope,
        resourceIds: Array.from({ length: 1001 }, () => createEntityId()),
        limit: 2
      })
    ).rejects.toThrow('Too many resources for one deletion page');
    expect(
      await repo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [],
        limit: 0
      })
    ).toBe(0);
    expect(
      await repo.deleteByResources({
        teamId: 'bad-team',
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [pageScope.resourceId],
        limit: 0
      })
    ).toBe(0);
    // 重复 ID 去重后 <= 1000 允许单页删除
    const dupOnlyId = createEntityId();
    expect(
      await repo.deleteByResources({
        ...pageScope,
        resourceIds: Array.from({ length: 1001 }, () => dupOnlyId),
        limit: 2
      })
    ).toBe(0);

    // 各类删除入口与跨团队隔离
    expect(
      await repo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: []
      })
    ).toBe(0);
    expect(
      await repo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [existingId, otherTeamResourceId]
      })
    ).toBe(1);
    expect(
      await repo.findPermission({
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: otherTeamResourceId,
        collaborator: { tmbId: ownerId }
      })
    ).toBe(OwnerRoleVal);

    // deleteByResourceIdsForTeams 仅清理指定团队
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: otherTeamResourceId,
      collaborator: { tmbId: ownerId },
      permission: ReadRoleVal
    });
    expect(
      await repo.deleteByResourceIdsForTeams({
        teamIds: [teamId],
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: [otherTeamResourceId]
      })
    ).toBe(1);
    expect(
      await repo.findPermission({
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: otherTeamResourceId,
        collaborator: { tmbId: ownerId }
      })
    ).toBe(OwnerRoleVal);

    // deleteByResourceIdsAcrossTeams 清理全部团队
    const sharedModelId = createEntityId();
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: sharedModelId,
      collaborator: { tmbId: ownerId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: sharedModelId,
      collaborator: { tmbId: ownerId },
      permission: ReadRoleVal
    });
    expect(
      await repo.deleteByResourceIdsAcrossTeams({
        resourceType: PerResourceTypeEnum.model,
        resourceIds: [sharedModelId]
      })
    ).toBe(2);

    // deleteCollaborator 的 excludeResourceType 与 deleteByTeam
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: existingId,
      collaborator: { tmbId: ownerId },
      permission: ReadRoleVal
    });
    expect(
      await repo.deleteCollaborator({
        teamId,
        collaborator: { tmbId: ownerId },
        excludeResourceType: PerResourceTypeEnum.collection
      })
    ).toBe(1);

    // 同时传入 resourceType 与 excludeResourceType 时显式包含优先，且 findDistinctTeamIdsByCollaborator 支持事务内查询
    const modelResourceId = createEntityId();
    const modelGroupId = createEntityId();
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: modelResourceId,
      collaborator: { groupId: modelGroupId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: existingId,
      collaborator: { groupId: modelGroupId },
      permission: ReadRoleVal
    });
    await runInTransaction(
      async (tx) => {
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            tx
          })
        ).toEqual([teamId]);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            resourceIds: [modelResourceId],
            tx
          })
        ).toEqual([teamId]);
        // 存在匹配模型 ACL 时校验空数组、全非法 resourceIds 与非法协作者 ID 均返回空集，防止退化为忽略过滤
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            resourceIds: [],
            tx
          })
        ).toEqual([]);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            resourceIds: ['invalid-oid'],
            tx
          })
        ).toEqual([]);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { tmbId: 'invalid-oid' },
            resourceType: PerResourceTypeEnum.model,
            tx
          })
        ).toEqual([]);
        expect(
          await repo.deleteCollaborator({
            teamId,
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            excludeResourceType: PerResourceTypeEnum.model,
            tx
          })
        ).toBe(1);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { groupId: modelGroupId },
            resourceType: PerResourceTypeEnum.model,
            tx
          })
        ).toEqual([]);
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    // 跨 1000 条分片边界（1001 个 resourceId）：第二个团队仅命中尾片第 1001 个资源，返回去重后的全部受影响团队
    const chunkGroupId = createEntityId();
    const tailTeamId = createEntityId();
    const nonModelTailTeamId = createEntityId();
    const crossChunkResourceIds = Array.from({ length: 1001 }, () => createEntityId());
    const firstChunkResourceId = crossChunkResourceIds[0];
    const tailChunkResourceId = crossChunkResourceIds[1000];
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: firstChunkResourceId,
      collaborator: { groupId: chunkGroupId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: tailChunkResourceId,
      collaborator: { groupId: chunkGroupId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId: tailTeamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: tailChunkResourceId,
      collaborator: { groupId: chunkGroupId },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId: nonModelTailTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: tailChunkResourceId,
      collaborator: { groupId: chunkGroupId },
      permission: ReadRoleVal
    });

    const crossChunkTeams = await repo.findDistinctTeamIdsByCollaborator({
      collaborator: { groupId: chunkGroupId },
      resourceType: PerResourceTypeEnum.model,
      resourceIds: crossChunkResourceIds
    });
    expect([...crossChunkTeams].sort()).toEqual([teamId, tailTeamId].sort());
    expect(new Set(crossChunkTeams).size).toBe(2);

    await repo.deleteCollaborator({
      collaborator: { groupId: chunkGroupId }
    });
    await repo.deleteCollaborator({
      teamId: otherTeamId,
      collaborator: { groupId: modelGroupId },
      resourceType: PerResourceTypeEnum.app
    });
    expect(
      await repo.deleteByResource({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: dupResourceId
      })
    ).toBe(1);
    expect(await repo.deleteByTeam({ teamId })).toBe(1001);
    expect(await repo.findByTeam({ teamId, resourceType: PerResourceTypeEnum.collection })).toEqual(
      []
    );
    expect(
      await repo.findByTeam({ teamId: otherTeamId, resourceType: PerResourceTypeEnum.collection })
    ).toHaveLength(1);
  });

  it('executes transactional replaceResource, replaceResources (chunked), replaceTeam, patchResources, and applyRowMutations with rollback & conflict checks', async () => {
    const teamId = createEntityId();
    const firstId = createEntityId();
    const secondId = createEntityId();
    const tmbA = createEntityId();
    const tmbB = createEntityId();
    const groupId = createEntityId();
    const orgId = createEntityId();

    // 1. 多步写契约在缺失 tx 时全部 fail-closed
    await expect(
      Reflect.apply(repo.replaceResource, repo, [
        {
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: firstId,
          collaborators: [{ tmbId: tmbA, permission: ReadRoleVal }]
        }
      ])
    ).rejects.toBeInstanceOf(DbConfigurationError);
    await expect(
      Reflect.apply(repo.replaceResources, repo, [
        {
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resources: [{ resourceId: firstId, collaborators: [] }]
        }
      ])
    ).rejects.toBeInstanceOf(DbConfigurationError);
    await expect(
      Reflect.apply(repo.replaceTeam, repo, [
        {
          teamId,
          collaborators: [{ tmbId: tmbA, permission: ManageRoleVal }]
        }
      ])
    ).rejects.toBeInstanceOf(DbConfigurationError);
    await expect(
      Reflect.apply(repo.patchResources, repo, [
        {
          teamId,
          resourceType: PerResourceTypeEnum.app,
          patches: [
            {
              resourceId: firstId,
              collaborator: { tmbId: tmbA },
              action: 'insert',
              permission: ReadRoleVal
            }
          ]
        }
      ])
    ).rejects.toBeInstanceOf(DbConfigurationError);
    await expect(
      Reflect.apply(repo.applyRowMutations, repo, [
        {
          teamId,
          operations: [{ action: 'delete', id: createEntityId() }]
        }
      ])
    ).rejects.toBeInstanceOf(DbConfigurationError);

    // 2. replaceResources 跨 1000 分片替换 + 清空目标资源
    const manyCollaborators = Array.from({ length: 1001 }, (_, idx) => ({
      tmbId: createEntityId(),
      permission: idx === 0 ? WriteRoleVal : ReadRoleVal
    }));
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: firstId,
      collaborator: { tmbId: tmbA },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: secondId,
      collaborator: { tmbId: tmbA },
      permission: ManageRoleVal
    });

    await runInTransaction(
      async (tx) => {
        await repo.replaceResources({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resources: [
            { resourceId: firstId, collaborators: manyCollaborators },
            { resourceId: secondId, collaborators: [] }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const replacedRows = await repo.findByResourceIds({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [firstId, secondId]
    });
    expect(replacedRows).toHaveLength(1001);
    expect(replacedRows.find((r) => r.tmbId === manyCollaborators[0].tmbId)?.permission).toBe(
      WriteRoleVal
    );

    // 3. replaceResource 与事务回滚验证
    await runInTransaction(
      async (tx) => {
        await repo.replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: firstId,
          collaborators: [
            { tmbId: tmbA, permission: ReadRoleVal },
            { groupId, permission: ManageRoleVal }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.replaceResource({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: firstId,
            collaborators: [{ tmbId: tmbB, permission: OwnerRoleVal }],
            tx
          });
          throw new Error('force rollback');
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    expect(
      await repo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: firstId
      })
    ).toHaveLength(2);

    // 4. patchResources 正常 insert/update/delete，以及并发漂移 (matchedCount 缺失 / 重复插入) 报 DbTransactionConflictError
    await runInTransaction(
      async (tx) => {
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          patches: [
            {
              resourceId: firstId,
              collaborator: { tmbId: tmbA },
              action: 'update',
              permission: WriteRoleVal
            },
            { resourceId: firstId, collaborator: { groupId }, action: 'delete' },
            {
              resourceId: firstId,
              collaborator: { orgId },
              action: 'insert',
              permission: ReadRoleVal
            }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const patched = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: firstId
    });
    expect(patched).toHaveLength(2);
    expect(patched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: tmbA, permission: WriteRoleVal }),
        expect.objectContaining({ orgId, permission: ReadRoleVal })
      ])
    );

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            patches: [
              {
                resourceId: firstId,
                collaborator: { tmbId: tmbB },
                action: 'update',
                permission: ManageRoleVal
              }
            ],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbTransactionConflictError);

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            patches: [
              {
                resourceId: firstId,
                collaborator: { tmbId: tmbA },
                action: 'insert',
                permission: ReadRoleVal
              }
            ],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbTransactionConflictError);

    // 5. replaceTeam & applyRowMutations
    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({
          teamId,
          collaborators: [{ tmbId: tmbA, permission: ManageRoleVal }],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const teamRows = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(teamRows).toHaveLength(1);
    expect(teamRows[0]).toMatchObject({ tmbId: tmbA, permission: ManageRoleVal });

    const existingRowId = patched.find((r) => r.tmbId === tmbA)!._id;
    const orgRowId = patched.find((r) => r.orgId === orgId)!._id;
    const targetOrgId = createEntityId();
    await runInTransaction(
      async (tx) => {
        await repo.applyRowMutations({
          teamId,
          operations: [
            { action: 'updatePermission', id: existingRowId, permission: ManageRoleVal },
            { action: 'reassignOrg', id: orgRowId, orgId: targetOrgId }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const afterMutations = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: firstId
    });
    expect(afterMutations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: tmbA, permission: ManageRoleVal }),
        expect.objectContaining({ orgId: targetOrgId, permission: ReadRoleVal })
      ])
    );
    expect(afterMutations).toHaveLength(2);

    // reassignTmb 与 delete 操作
    await runInTransaction(
      async (tx) => {
        await repo.applyRowMutations({
          teamId,
          operations: [
            { action: 'reassignTmb', id: existingRowId, tmbId: tmbB, permission: OwnerRoleVal },
            { action: 'delete', id: orgRowId }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const afterReassign = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: firstId
    });
    expect(afterReassign).toEqual([
      expect.objectContaining({ tmbId: tmbB, permission: OwnerRoleVal })
    ]);
  });

  it('preserves non-negative safe integer role values beyond 32-bit OwnerRoleVal across all write paths and rejects invalid values', async () => {
    const repo = injectRepo(ResourcePermissionRepoToken);
    const teamId = createEntityId();
    const resourceId = createEntityId();
    const tmbA = createEntityId();
    const tmbB = createEntityId();
    const aboveUint32 = OwnerRoleVal + 1;
    const aboveUint32WithRead = aboveUint32 + ReadRoleVal;

    expect(ResourcePermissionValueWriteSchema.safeParse(0).success).toBe(true);
    expect(ResourcePermissionValueWriteSchema.safeParse(OwnerRoleVal).success).toBe(true);
    expect(ResourcePermissionValueWriteSchema.safeParse(aboveUint32).success).toBe(true);
    expect(ResourcePermissionValueWriteSchema.safeParse(Number.MAX_SAFE_INTEGER).success).toBe(
      true
    );
    expect(ResourcePermissionValueWriteSchema.safeParse(-1).success).toBe(false);
    expect(ResourcePermissionValueWriteSchema.safeParse(1.5).success).toBe(false);
    expect(ResourcePermissionValueWriteSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(
      false
    );
    expect(ResourcePermissionValueWriteSchema.safeParse(Number.NaN).success).toBe(false);

    await expect(
      repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: tmbA },
        permission: -1
      })
    ).rejects.toThrow();

    // 单条 upsert（团队级）：兼容原有 API 接受的 > OwnerRoleVal 非负安全整数
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: tmbA },
      permission: aboveUint32
    });
    await expect(
      repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: tmbA }
      })
    ).resolves.toBe(aboveUint32);

    // 批量全量替换（团队级 & 资源级）与增量补丁/行变更回写
    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({
          teamId,
          collaborators: [
            { tmbId: tmbA, permission: aboveUint32 },
            { tmbId: tmbB, permission: Number.MAX_SAFE_INTEGER }
          ],
          tx
        });
        await repo.replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId,
          collaborators: [{ tmbId: tmbA, permission: aboveUint32 }],
          tx
        });
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          patches: [
            {
              resourceId,
              collaborator: { tmbId: tmbA },
              action: 'update',
              permission: aboveUint32WithRead
            }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    const appRows = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId
    });
    expect(appRows).toEqual([
      expect.objectContaining({ tmbId: tmbA, permission: aboveUint32WithRead })
    ]);

    await runInTransaction(
      async (tx) => {
        await repo.applyRowMutations({
          teamId,
          operations: [
            { action: 'updatePermission', id: appRows[0]._id, permission: aboveUint32WithRead }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    // 超 32 位非负整数落库后，$bitsAnySet 位掩码查询仍保持低位精确匹配
    await expect(
      repo.findDistinctResourceIdsWithAnyPermissionBits({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceIds: [resourceId],
        tmbId: tmbA,
        groupIds: [],
        orgIds: [],
        permissionMask: ReadRoleVal
      })
    ).resolves.toEqual([resourceId]);
    await expect(
      repo.findDistinctResourceIdsWithAnyPermissionBits({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceIds: [resourceId],
        tmbId: tmbA,
        groupIds: [],
        orgIds: [],
        permissionMask: WriteRoleVal
      })
    ).resolves.toEqual([]);
  });

  it('handles idempotent patchResources updates, >1000 chunk patches, applyRowMutations conflicts, invalid cursors, and wrong-dialect/log tx guards', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbA = createEntityId();
    const tmbB = createEntityId();
    const orgA = createEntityId();
    const orgB = createEntityId();
    const resourceId = createEntityId();

    // 1. 团队级 upsert 覆盖、replaceTeam 清空与 deleteByResource 省略 resourceId 清理
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: tmbA },
      permission: ReadRoleVal
    });
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: tmbA },
      permission: ManageRoleVal
    });
    expect(
      await repo.findByResource({ teamId, resourceType: PerResourceTypeEnum.team })
    ).toHaveLength(1);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: tmbA }
      })
    ).toBe(ManageRoleVal);

    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({ teamId, collaborators: [], tx });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    expect(await repo.findByResource({ teamId, resourceType: PerResourceTypeEnum.team })).toEqual(
      []
    );

    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: tmbB },
      permission: ReadRoleVal
    });
    expect(await repo.deleteByResource({ teamId, resourceType: PerResourceTypeEnum.team })).toBe(1);

    // 1b. 团队级 upsertCollaborator 与 replaceTeam 共享同一唯一约束槽位；
    // OceanBase 采用方案 A 两态（统一落空字节串哨兵，findByTeam 返回空），Mongo 历史显式 null 差异见下方 Mongo 单测。
    const nullTrackTeamId = createEntityId();
    const nullTrackTmbId = createEntityId();
    await repo.upsertCollaborator({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: nullTrackTmbId },
      permission: ReadRoleVal
    });
    const afterFirstUpsert = await repo.findByResource({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(afterFirstUpsert).toHaveLength(1);
    expect(afterFirstUpsert[0]).toMatchObject({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team,
      tmbId: nullTrackTmbId,
      permission: ReadRoleVal
    });
    expect(afterFirstUpsert[0]?.resourceId).toBeUndefined();
    if (ctx.dialect === 'oceanbase') {
      expect(Object.hasOwn(afterFirstUpsert[0]!, 'resourceId')).toBe(false);
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
    }

    await repo.upsertCollaborator({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: nullTrackTmbId },
      permission: WriteRoleVal
    });
    const afterSecondUpsert = await repo.findByResource({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(afterSecondUpsert).toHaveLength(1);
    expect(afterSecondUpsert[0]?.permission).toBe(WriteRoleVal);
    if (ctx.dialect === 'oceanbase') {
      expect(Object.hasOwn(afterSecondUpsert[0]!, 'resourceId')).toBe(false);
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
    }

    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({
          teamId: nullTrackTeamId,
          collaborators: [{ tmbId: nullTrackTmbId, permission: WriteRoleVal }],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const afterReplace = await repo.findByResource({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(afterReplace).toHaveLength(1);
    expect(afterReplace[0]?.permission).toBe(WriteRoleVal);
    expect(afterReplace[0]?.resourceId).toBeUndefined();
    if (ctx.dialect === 'oceanbase') {
      expect(Object.hasOwn(afterReplace[0]!, 'resourceId')).toBe(false);
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
    }

    await repo.upsertCollaborator({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team,
      collaborator: { tmbId: nullTrackTmbId },
      permission: ManageRoleVal
    });
    const afterUpsertOnReplace = await repo.findByResource({
      teamId: nullTrackTeamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(afterUpsertOnReplace).toHaveLength(1);
    expect(afterUpsertOnReplace[0]?.permission).toBe(ManageRoleVal);
    expect(afterUpsertOnReplace[0]?.resourceId).toBeUndefined();
    if (ctx.dialect === 'oceanbase') {
      expect(Object.hasOwn(afterUpsertOnReplace[0]!, 'resourceId')).toBe(false);
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
    }

    // 2. patchResources 幂等相同 permission 更新（验证 CLIENT_FOUND_ROWS / matchedCount）及跨 1000 分片事务回滚
    const bulkIds = Array.from({ length: 1002 }, () => createEntityId());
    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: bulkIds.map((id) => ({
        resourceId: id,
        collaborators: [{ tmbId: tmbA, permission: ReadRoleVal }]
      }))
    });
    await runInTransaction(
      async (tx) => {
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          patches: [
            // 值未变化（仍为 ReadRoleVal）
            {
              resourceId: bulkIds[0]!,
              collaborator: { tmbId: tmbA },
              action: 'update',
              permission: ReadRoleVal
            },
            // 跨 1000 分片混合更新与删除
            ...bulkIds.slice(1, 1001).map((id) => ({
              resourceId: id,
              collaborator: { tmbId: tmbA },
              action: 'update' as const,
              permission: WriteRoleVal
            })),
            {
              resourceId: bulkIds[1001]!,
              collaborator: { tmbId: tmbA },
              action: 'delete'
            }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: bulkIds[0]!,
        collaborator: { tmbId: tmbA }
      })
    ).toBe(ReadRoleVal);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: bulkIds[1000]!,
        collaborator: { tmbId: tmbA }
      })
    ).toBe(WriteRoleVal);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: bulkIds[1001]!,
        collaborator: { tmbId: tmbA }
      })
    ).toBeNull();

    // 缺失目标行的 update 必须抛 DbTransactionConflictError 并回滚同批 delete/insert
    const missingResId = createEntityId();
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            patches: [
              {
                resourceId: bulkIds[0]!,
                collaborator: { tmbId: tmbA },
                action: 'delete'
              },
              {
                resourceId: missingResId,
                collaborator: { tmbId: tmbA },
                action: 'update',
                permission: ManageRoleVal
              }
            ],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbTransactionConflictError);
    expect(
      await repo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: bulkIds[0]!,
        collaborator: { tmbId: tmbA }
      })
    ).toBe(ReadRoleVal);

    // 3. applyRowMutations 唯一键冲突映射 DbUniqueConflictError，且严格校验 teamId 隔离
    await repo.insertResources({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resources: [
        {
          resourceId,
          collaborators: [
            { tmbId: tmbA, permission: ReadRoleVal },
            { tmbId: tmbB, permission: WriteRoleVal },
            { orgId: orgA, permission: ReadRoleVal },
            { orgId: orgB, permission: ManageRoleVal }
          ]
        }
      ]
    });
    await repo.upsertCollaborator({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId,
      collaborator: { tmbId: tmbA },
      permission: OwnerRoleVal
    });
    const currentRows = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId
    });
    const rowTmbA = currentRows.find((r) => r.tmbId === tmbA)!;
    const rowOrgA = currentRows.find((r) => r.orgId === orgA)!;
    const otherTeamRows = await repo.findByResource({
      teamId: otherTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId
    });
    const foreignRowId = otherTeamRows[0]!._id;

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.applyRowMutations({
            teamId,
            operations: [{ action: 'reassignTmb', id: rowTmbA._id, tmbId: tmbB }],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.applyRowMutations({
            teamId,
            operations: [{ action: 'reassignOrg', id: rowOrgA._id, orgId: orgB }],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 跨团队 rowId 操作必须 no-op 不越权修改
    await runInTransaction(
      async (tx) => {
        await repo.applyRowMutations({
          teamId,
          operations: [
            { action: 'updatePermission', id: foreignRowId, permission: NullRoleVal },
            { action: 'delete', id: foreignRowId }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    expect(
      await repo.findPermission({
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        collaborator: { tmbId: tmbA }
      })
    ).toBe(OwnerRoleVal);

    // 4. findCollaboratorResourcePage 非法游标在合法团队/协作者时抛 RangeError，否则短路返回空集
    await expect(
      repo.findCollaboratorResourcePage({
        teamId,
        collaborator: { tmbId: tmbA },
        resourceType: PerResourceTypeEnum.app,
        afterId: 'bad-cursor',
        limit: 10
      })
    ).rejects.toBeInstanceOf(RangeError);
    expect(
      await repo.findCollaboratorResourcePage({
        teamId: 'bad-team-id',
        collaborator: { tmbId: tmbA },
        resourceType: PerResourceTypeEnum.app,
        afterId: 'bad-cursor',
        limit: 10
      })
    ).toEqual({ items: [] });
    expect(
      await repo.findByTeam({
        teamId: 'bad-team-id',
        resourceType: PerResourceTypeEnum.team
      })
    ).toEqual([]);

    // 5. 错误数据源（log）与外方言事务 tx 即使空输入早退也必须 fail-closed 拒绝
    const oppositeDialect = backend.dialect === 'mongo' ? 'oceanbase' : 'mongo';
    const oppositeTx = createManagedDbSession({
      dialect: oppositeDialect,
      datasource: 'main',
      nativeTx: null
    });
    const logTx = createManagedDbSession({
      dialect: backend.dialect,
      datasource: 'log',
      nativeTx: null
    });
    try {
      for (const badTx of [oppositeTx.session, logTx.session]) {
        await expect(
          repo.listResourcePage({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: 'bad-id',
            limit: 2,
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.deleteByResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceIds: [],
            limit: 2,
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.findByResourceIds({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceIds: [],
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.deleteByResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceIds: [],
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.replaceResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resources: [],
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            patches: [],
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.applyRowMutations({
            teamId,
            operations: [],
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.findDistinctTeamIdsByCollaborator({
            collaborator: { tmbId: 'invalid-oid' },
            resourceType: PerResourceTypeEnum.model,
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.findByTeam({
            teamId: 'bad-team-id',
            resourceType: PerResourceTypeEnum.team,
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        await expect(
          repo.deleteCollaborator({
            teamId,
            collaborator: { tmbId: 'invalid-oid' },
            tx: badTx
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      }
    } finally {
      await oppositeTx.dispose('aborted');
      await logTx.dispose('aborted');
    }
  });

  it('rejects duplicate collaborator targets (including case variants) before deleting the existing team snapshot in replaceTeam', async () => {
    const teamId = createEntityId();
    const existingTmb = createEntityId();
    const duplicateTmb = createEntityId();
    const duplicateGroup = createEntityId();
    const duplicateOrg = createEntityId();
    const sharedPrincipalId = createEntityId();

    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({
          teamId,
          collaborators: [{ tmbId: existingTmb, permission: WriteRoleVal }],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    const duplicateCases = [
      [
        { tmbId: duplicateTmb.toLowerCase(), permission: ReadRoleVal },
        { tmbId: duplicateTmb.toUpperCase(), permission: WriteRoleVal }
      ],
      [
        { groupId: duplicateGroup.toLowerCase(), permission: ReadRoleVal },
        { groupId: duplicateGroup.toUpperCase(), permission: WriteRoleVal }
      ],
      [
        { orgId: duplicateOrg.toLowerCase(), permission: ReadRoleVal },
        { orgId: duplicateOrg.toUpperCase(), permission: WriteRoleVal }
      ]
    ] as const;

    for (const collaborators of duplicateCases) {
      let caught: unknown;
      await runInTransaction(
        async (tx) => {
          try {
            await repo.replaceTeam({
              teamId,
              collaborators,
              tx
            });
          } catch (error) {
            caught = error;
          }
        },
        { repos: [ResourcePermissionRepoToken] }
      );

      expect(isDbUniqueConflictError(caught)).toBe(true);
      expect(caught).toBeInstanceOf(DbUniqueConflictError);
      expect(caught).toMatchObject({
        table: 'resource_permissions',
        constraint: 'fg_rp_uniq_res_clb',
        message: 'Duplicate collaborator target in team permission snapshot'
      });

      // 即使事务内吞掉异常并提交，删除前拦截也确保原团队快照未被清空或覆写。
      const snapshotAfterDuplicate = await repo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.team
      });
      expect(snapshotAfterDuplicate).toHaveLength(1);
      expect(snapshotAfterDuplicate[0]).toMatchObject({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        tmbId: existingTmb,
        permission: WriteRoleVal
      });
    }

    // 同一 24-hex ID 分属不同协作者主体类型时互不冲突。
    await runInTransaction(
      async (tx) => {
        await repo.replaceTeam({
          teamId,
          collaborators: [
            { tmbId: sharedPrincipalId.toLowerCase(), permission: ReadRoleVal },
            { groupId: sharedPrincipalId.toUpperCase(), permission: WriteRoleVal },
            { orgId: sharedPrincipalId.toLowerCase(), permission: ManageRoleVal }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    const distinctPrincipals = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.team
    });
    expect(distinctPrincipals).toHaveLength(3);
    expect(distinctPrincipals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: sharedPrincipalId, permission: ReadRoleVal }),
        expect.objectContaining({ groupId: sharedPrincipalId, permission: WriteRoleVal }),
        expect.objectContaining({ orgId: sharedPrincipalId, permission: ManageRoleVal })
      ])
    );
  });

  it('preserves trailing spaces, pure spaces, exact duplicate-key conflicts, and backslashes for legacy model keys', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const spaceTmbId = createEntityId();
    const backslashTmbId = createEntityId();

    const insertLegacyRow = async ({
      targetTmbId,
      resourceId,
      resourceName,
      permission
    }: {
      targetTmbId: string;
      resourceId?: string;
      resourceName?: string;
      permission: number;
    }) => {
      if (ctx.dialect === 'oceanbase') {
        await ctx.insertRawRow({
          table: ResourcePermissionTableName,
          row: {
            _id: createEntityId(),
            team_id: teamId,
            resource_type: PerResourceTypeEnum.model,
            resource_id: Buffer.from(resourceId ?? '', 'utf8'),
            resource_name: Buffer.from(resourceName ?? '', 'utf8'),
            collaborator_type: 'tmb',
            collaborator_id: targetTmbId,
            permission
          }
        });
        return;
      }

      await ctx.insertRawRow({
        table: ResourcePermissionCollectionName,
        row: {
          _id: new Types.ObjectId(createEntityId()),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(targetTmbId),
          resourceType: PerResourceTypeEnum.model,
          ...(resourceId !== undefined ? { resourceId } : {}),
          ...(resourceName !== undefined ? { resourceName } : {}),
          permission
        }
      });
    };

    // 1. 尾空格区分：legacy resourceName ('key' vs 'key ') 与 legacy resourceId ('model-key' vs 'model-key ') 均可共存
    await insertLegacyRow({ targetTmbId: tmbId, resourceName: 'key', permission: ReadRoleVal });
    await insertLegacyRow({ targetTmbId: tmbId, resourceName: 'key ', permission: WriteRoleVal });
    await insertLegacyRow({
      targetTmbId: tmbId,
      resourceId: 'model-key',
      permission: ReadRoleVal
    });
    await insertLegacyRow({
      targetTmbId: tmbId,
      resourceId: 'model-key ',
      permission: ManagePermissionVal
    });

    const teamModelRows = await repo.findByTeam({
      teamId,
      resourceType: PerResourceTypeEnum.model
    });
    expect(teamModelRows.filter((row) => row.resourceName !== undefined)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceName: 'key', permission: ReadRoleVal }),
        expect.objectContaining({ resourceName: 'key ', permission: WriteRoleVal })
      ])
    );
    expect(teamModelRows.find((row) => row.resourceName === 'key')?.resourceId).toBeUndefined();
    expect(teamModelRows.find((row) => row.resourceName === 'key ')?.resourceId).toBeUndefined();

    const distinctModelIds = await repo.findDistinctResourceIdsByCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      tmbId
    });
    expect(distinctModelIds.sort()).toEqual(['model-key', 'model-key ']);

    // 2. 纯空格 resourceName = ' ' 不得被 findByTeam 过滤丢失（OCTET_LENGTH > 0）
    await insertLegacyRow({
      targetTmbId: spaceTmbId,
      resourceName: ' ',
      permission: ReadRoleVal
    });
    const spaceRows = await repo.findByTeam({
      teamId,
      resourceType: PerResourceTypeEnum.model
    });
    const pureSpaceRow = spaceRows.find((row) => row.tmbId === spaceTmbId);
    expect(pureSpaceRow).toMatchObject({
      resourceName: ' ',
      permission: ReadRoleVal
    });
    expect(pureSpaceRow?.resourceId).toBeUndefined();

    // 3. 完全相同的历史键触发唯一约束冲突（OB 1062 fg_rp_uniq_res_clb -> DbUniqueConflictError）
    if (ctx.dialect === 'oceanbase') {
      const executor = getOceanBaseExecutor<ResourcePermissionDatabase>();
      let duplicateError: unknown;
      try {
        await insertLegacyRow({
          targetTmbId: tmbId,
          resourceName: 'key',
          permission: ManageRoleVal
        });
      } catch (error) {
        duplicateError = error;
      }
      expect(duplicateError).toBeDefined();
      expect(extractOceanBaseDuplicateKeyName(duplicateError)).toBe('fg_rp_uniq_res_clb');
      expect(duplicateError).toMatchObject({ errno: 1062 });

      // 也确认仓储 withUniqueConflict/applyRowMutations 路径将 1062 映射为 DbUniqueConflictError
      await insertLegacyRow({
        targetTmbId: spaceTmbId,
        resourceName: 'key',
        permission: ReadRoleVal
      });
      const seededRows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select(['_id'])
        .where('team_id', '=', teamId)
        .where('resource_type', '=', PerResourceTypeEnum.model)
        .where('resource_name', '=', Buffer.from('key', 'utf8'))
        .where('collaborator_type', '=', 'tmb')
        .where('collaborator_id', '=', spaceTmbId)
        .executeTakeFirstOrThrow();

      let mappedConflict: unknown;
      try {
        await runInTransaction(
          async (tx) => {
            await repo.applyRowMutations({
              teamId,
              operations: [{ action: 'reassignTmb', id: seededRows._id, tmbId }],
              tx
            });
          },
          { repos: [ResourcePermissionRepoToken] }
        );
      } catch (error) {
        mappedConflict = error;
      }
      expect(mappedConflict).toBeInstanceOf(DbUniqueConflictError);
      expect(mappedConflict).toMatchObject({
        table: ResourcePermissionTableName,
        constraint: 'fg_rp_uniq_res_clb'
      });

      // 4. NO_BACKSLASH_ESCAPES 会话内同一连接写/读单反斜杠历史键（finally 还原 sql_mode）
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor<ResourcePermissionDatabase>({ tx });
          const modeRow = await sql<{
            sql_mode: string;
          }>`SELECT @@SESSION.sql_mode AS sql_mode`.execute(txDb);
          const originalMode = String(modeRow.rows[0]?.sql_mode ?? '');
          const nextMode = originalMode.includes('NO_BACKSLASH_ESCAPES')
            ? originalMode
            : originalMode.length > 0
              ? `${originalMode},NO_BACKSLASH_ESCAPES`
              : 'NO_BACKSLASH_ESCAPES';
          await sql`SET SESSION sql_mode = ${nextMode}`.execute(txDb);
          try {
            await txDb
              .insertInto(ResourcePermissionTableName)
              .values([
                {
                  _id: createEntityId(),
                  team_id: teamId,
                  resource_type: PerResourceTypeEnum.model,
                  resource_id: Buffer.alloc(0),
                  resource_name: Buffer.from('legacy\\model', 'utf8'),
                  collaborator_type: 'tmb',
                  collaborator_id: backslashTmbId,
                  permission: ReadRoleVal
                },
                {
                  _id: createEntityId(),
                  team_id: teamId,
                  resource_type: PerResourceTypeEnum.model,
                  resource_id: Buffer.from('model\\key', 'utf8'),
                  resource_name: Buffer.alloc(0),
                  collaborator_type: 'tmb',
                  collaborator_id: backslashTmbId,
                  permission: WriteRoleVal
                }
              ])
              .execute();

            const afterTeamRows = await repo.findByTeam({
              teamId,
              resourceType: PerResourceTypeEnum.model,
              tx
            });
            expect(afterTeamRows.find((row) => row.tmbId === backslashTmbId)?.resourceName).toBe(
              'legacy\\model'
            );
            expect(
              await repo.findDistinctResourceIdsByCollaborators({
                teamId,
                resourceType: PerResourceTypeEnum.model,
                tmbId: backslashTmbId,
                tx
              })
            ).toEqual(['model\\key']);
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(txDb);
          }
        },
        { repos: [ResourcePermissionRepoToken] }
      );
      return;
    }

    await expect(
      insertLegacyRow({
        targetTmbId: tmbId,
        resourceName: 'key',
        permission: ManageRoleVal
      })
    ).rejects.toThrow(/E11000/);

    await insertLegacyRow({
      targetTmbId: backslashTmbId,
      resourceName: 'legacy\\model',
      permission: ReadRoleVal
    });
    await insertLegacyRow({
      targetTmbId: backslashTmbId,
      resourceId: 'model\\key',
      permission: WriteRoleVal
    });
    const mongoTeamRows = await repo.findByTeam({
      teamId,
      resourceType: PerResourceTypeEnum.model
    });
    expect(mongoTeamRows.find((row) => row.tmbId === backslashTmbId)?.resourceName).toBe(
      'legacy\\model'
    );
    expect(
      await repo.findDistinctResourceIdsByCollaborators({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        tmbId: backslashTmbId
      })
    ).toEqual(['model\\key']);
  });

  it('deduplicates and mutates backfilled model rows by resourceId while preserving legacy resourceName snapshot', async () => {
    const teamId = createEntityId();

    const seedBackfilledModelRow = async (resourceId: string, tmbId: string) => {
      if (ctx.dialect === 'oceanbase') {
        await ctx.insertRawRow({
          table: ResourcePermissionTableName,
          row: {
            _id: createEntityId(),
            team_id: teamId,
            resource_type: PerResourceTypeEnum.model,
            resource_id: Buffer.from(resourceId, 'utf8'),
            resource_name: Buffer.from('legacy-a', 'utf8'),
            collaborator_type: 'tmb',
            collaborator_id: tmbId,
            permission: 1
          }
        });
      } else {
        await ctx.insertRawRow({
          table: ResourcePermissionCollectionName,
          row: {
            _id: new Types.ObjectId(createEntityId()),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            resourceType: PerResourceTypeEnum.model,
            resourceId: new Types.ObjectId(resourceId),
            resourceName: 'legacy-a',
            permission: 1
          }
        });
      }

      const seeded = await repo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId
      });
      expect(seeded).toHaveLength(1);
      expect(seeded[0]).toMatchObject({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId,
        resourceName: 'legacy-a',
        tmbId,
        permission: 1
      });
    };

    // 每项使用独立 tmbId，避免触发 Mongo 存量 resourceName 部分唯一索引跨用例冲突。
    // 1. upsertCollaborator 更新原行权限并保留 legacy resourceName 快照
    const upsertOneId = createEntityId();
    const upsertOneTmbId = createEntityId();
    await seedBackfilledModelRow(upsertOneId, upsertOneTmbId);
    await repo.upsertCollaborator({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: upsertOneId,
      collaborator: { tmbId: upsertOneTmbId },
      permission: 2
    });
    const afterUpsertOne = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: upsertOneId
    });
    expect(afterUpsertOne).toHaveLength(1);
    expect(afterUpsertOne[0]).toMatchObject({
      resourceId: upsertOneId,
      resourceName: 'legacy-a',
      permission: 2
    });

    // 2. upsertResourceCollaborators 更新原行权限并保留 legacy resourceName 快照
    const upsertBatchId = createEntityId();
    const upsertBatchTmbId = createEntityId();
    await seedBackfilledModelRow(upsertBatchId, upsertBatchTmbId);
    await repo.upsertResourceCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      entries: [
        { resourceId: upsertBatchId, collaborator: { tmbId: upsertBatchTmbId }, permission: 4 }
      ]
    });
    const afterUpsertBatch = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: upsertBatchId
    });
    expect(afterUpsertBatch).toHaveLength(1);
    expect(afterUpsertBatch[0]).toMatchObject({
      resourceId: upsertBatchId,
      resourceName: 'legacy-a',
      permission: 4
    });

    // 3. insertResources 重复插入抛 DbUniqueConflictError 且不新增重复行
    const dupInsertId = createEntityId();
    const dupInsertTmbId = createEntityId();
    await seedBackfilledModelRow(dupInsertId, dupInsertTmbId);
    let insertErr: unknown;
    try {
      await repo.insertResources({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resources: [
          { resourceId: dupInsertId, collaborators: [{ tmbId: dupInsertTmbId, permission: 2 }] }
        ]
      });
    } catch (error) {
      insertErr = error;
    }
    expect(insertErr).toBeInstanceOf(DbUniqueConflictError);
    if (ctx.dialect === 'oceanbase') {
      expect(insertErr).toMatchObject({
        table: ResourcePermissionTableName,
        constraint: 'fg_rp_uniq_res_clb'
      });
    }
    const afterDupInsert = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: dupInsertId
    });
    expect(afterDupInsert).toHaveLength(1);
    expect(afterDupInsert[0]).toMatchObject({
      resourceId: dupInsertId,
      resourceName: 'legacy-a',
      permission: 1
    });

    // 4. patchResources update 更新原行权限并保留 legacy resourceName 快照
    const patchUpdateId = createEntityId();
    const patchUpdateTmbId = createEntityId();
    await seedBackfilledModelRow(patchUpdateId, patchUpdateTmbId);
    await runInTransaction(
      async (tx) => {
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.model,
          patches: [
            {
              resourceId: patchUpdateId,
              collaborator: { tmbId: patchUpdateTmbId },
              action: 'update',
              permission: 4
            }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    const afterPatchUpdate = await repo.findByResource({
      teamId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: patchUpdateId
    });
    expect(afterPatchUpdate).toHaveLength(1);
    expect(afterPatchUpdate[0]).toMatchObject({
      resourceId: patchUpdateId,
      resourceName: 'legacy-a',
      permission: 4
    });

    // 5. patchResources delete 删除原行
    const patchDeleteId = createEntityId();
    const patchDeleteTmbId = createEntityId();
    await seedBackfilledModelRow(patchDeleteId, patchDeleteTmbId);
    await runInTransaction(
      async (tx) => {
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.model,
          patches: [
            {
              resourceId: patchDeleteId,
              collaborator: { tmbId: patchDeleteTmbId },
              action: 'delete'
            }
          ],
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );
    expect(
      await repo.findByResource({
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: patchDeleteId
      })
    ).toEqual([]);
  });
});

describe('ResourcePermissionRepository Mongo-specific behavior, legacy upgrade, and IXSCAN verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('matches legacy team null/missing resourceId, resourceName rows, Decimal128 permission, and corrupted row tolerances', async () => {
    const harness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        ResourcePermissionMongoDoc,
        Model<ResourcePermissionMongoDoc>
      >(resourcePermissionMongoCollection);
      const rawCollection = model.collection;

      const teamId = new Types.ObjectId();
      const nullTmbId = new Types.ObjectId();
      const missingTmbId = new Types.ObjectId();
      const decimalTmbId = new Types.ObjectId();
      const corruptTmbId = new Types.ObjectId();
      const modelResourceId = new Types.ObjectId();

      await rawCollection.insertMany([
        {
          teamId,
          tmbId: nullTmbId,
          resourceType: PerResourceTypeEnum.team,
          resourceId: null,
          permission: ManagePermissionVal
        },
        {
          teamId,
          tmbId: missingTmbId,
          resourceType: PerResourceTypeEnum.team,
          permission: WritePermissionVal
        },
        {
          teamId,
          tmbId: decimalTmbId,
          resourceType: PerResourceTypeEnum.team,
          resourceId: null,
          permission: Types.Decimal128.fromString(String(ReadPermissionVal))
        },
        // 损坏行：缺少任意协作者 ID
        {
          teamId,
          resourceType: PerResourceTypeEnum.team,
          resourceId: null,
          permission: ReadPermissionVal
        },
        // 损坏行：非法 permission 值（用于点读 Fail-Fast 验证）
        {
          teamId,
          tmbId: corruptTmbId,
          resourceType: PerResourceTypeEnum.team,
          resourceId: null,
          permission: 'corrupted-not-a-number'
        },
        // 模型 resourceId 与旧 resourceName 混合行
        {
          teamId,
          tmbId: nullTmbId,
          resourceType: PerResourceTypeEnum.model,
          resourceId: modelResourceId,
          permission: ReadRoleVal
        },
        {
          teamId,
          tmbId: nullTmbId,
          resourceType: PerResourceTypeEnum.model,
          resourceName: 'legacy-gpt-4',
          permission: ReadRoleVal
        },
        // 非 24-hex 字符串型历史 model resourceId（验证 distinct 查询兼容）
        {
          teamId,
          tmbId: missingTmbId,
          resourceType: PerResourceTypeEnum.model,
          resourceId: 'model-with-manage',
          permission: ManagePermissionVal
        }
      ]);

      // 团队级 null/missing resourceId 与 Decimal128 兼容
      expect(
        await repo.findPermission({
          teamId: String(teamId),
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: String(nullTmbId) }
        })
      ).toBe(ManagePermissionVal);
      expect(
        await repo.findPermission({
          teamId: String(teamId),
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: String(missingTmbId) }
        })
      ).toBe(WritePermissionVal);
      expect(
        await repo.findPermission({
          teamId: String(teamId),
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: String(decimalTmbId) }
        })
      ).toBe(ReadPermissionVal);

      // 点读遇损坏行 Fail-Fast
      await expect(
        repo.findPermission({
          teamId: String(teamId),
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: String(corruptTmbId) }
        })
      ).rejects.toBeInstanceOf(DbRecordCorruptedError);

      // 列表读遇损坏行 Warn & Skip，正常行完整返回
      const teamRows = await repo.findByResource({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team
      });
      expect(teamRows).toHaveLength(3);

      // findByTeam 同时返回 resourceId 与 legacy resourceName 行
      const modelRows = await repo.findByTeam({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.model
      });
      expect(modelRows.map((row) => row.resourceName)).toContain('legacy-gpt-4');
      expect(modelRows.map((row) => row.resourceId)).toContain(String(modelResourceId));

      // distinct 查询兼容历史非 ObjectId 字符串 resourceId
      const distinctModelKeys = await repo.findDistinctResourceIdsByCollaborators({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.model,
        tmbId: String(missingTmbId),
        roleMask: ReadPermissionVal | ManagePermissionVal,
        bitMatchMode: 'any'
      });
      expect(distinctModelKeys).toEqual(['model-with-manage']);

      // 游标分页遇尾部损坏行仍基于原始 _id 推进，不发生死循环
      const corruptCursorCol = new Types.ObjectId();
      const validCursorCol = new Types.ObjectId();
      const pageTmbId = new Types.ObjectId();
      await rawCollection.insertMany([
        {
          _id: new Types.ObjectId(),
          teamId,
          tmbId: pageTmbId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: validCursorCol,
          permission: ReadRoleVal
        },
        {
          _id: new Types.ObjectId(),
          teamId,
          tmbId: pageTmbId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: 'corrupted-not-entity-id',
          permission: ReadRoleVal
        },
        {
          _id: new Types.ObjectId(),
          teamId,
          tmbId: pageTmbId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: corruptCursorCol,
          permission: ReadRoleVal
        }
      ]);
      const page1 = await repo.findCollaboratorResourcePage({
        teamId: String(teamId),
        collaborator: { tmbId: String(pageTmbId) },
        resourceType: PerResourceTypeEnum.collection,
        limit: 2
      });
      expect(page1.items.map((item) => item.resourceId)).toEqual([String(validCursorCol)]);
      expect(page1.nextCursor).toBeDefined();
      const page2 = await repo.findCollaboratorResourcePage({
        teamId: String(teamId),
        collaborator: { tmbId: String(pageTmbId) },
        resourceType: PerResourceTypeEnum.collection,
        afterId: page1.nextCursor,
        limit: 2
      });
      expect(page2.items.map((item) => item.resourceId)).toEqual([String(corruptCursorCol)]);
      expect(page2.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it('upgrades a legacy resource_permissions collection in place without recreating any of the 15 frozen indexes', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({ collections: [] });
    try {
      const legacySchema = new Schema(
        {
          teamId: Schema.Types.ObjectId,
          tmbId: Schema.Types.ObjectId,
          groupId: Schema.Types.ObjectId,
          orgId: Schema.Types.ObjectId,
          resourceType: String,
          permission: Number,
          resourceId: Schema.Types.ObjectId,
          resourceName: String
        },
        { versionKey: false }
      );
      const legacyModel = harness.client.connection.model(
        ResourcePermissionCollectionName,
        legacySchema,
        ResourcePermissionCollectionName
      );
      expect(legacyModel.collection.name).toBe(ResourcePermissionCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: resourcePermissionMongoCollection,
        legacyIndexes: legacyResourcePermissionIndexes,
        expectedCreatedIndexNames: [
          'fg_rp_dataset_page',
          'fg_rp_team_group',
          'fg_rp_team_org',
          'fg_rp_collection_tmb_page'
        ]
      });

      // _id_ + 15 条存量冻结索引 + 2 条协作主体索引 + 1 条知识库授权分页索引 + 1 条集合成员授权分页索引
      expect(liveIndexes).toHaveLength(20);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN without COLLSCAN across hot queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        ResourcePermissionMongoDoc,
        Model<ResourcePermissionMongoDoc>
      >(resourcePermissionMongoCollection);
      const teamId = createEntityId();
      const resourceId = createEntityId();
      const tmbId = createEntityId();
      const groupId = createEntityId();

      const orgId = createEntityId();

      await repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId,
        collaborator: { tmbId },
        permission: OwnerRoleVal
      });
      await repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId,
        collaborator: { groupId },
        permission: ReadRoleVal
      });
      await repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId,
        collaborator: { orgId },
        permission: ReadRoleVal
      });

      const byResource = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findByResource({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId
          })
      });
      expect(byResource.explain.hasStage('IXSCAN')).toBe(true);
      expect(byResource.explain.hasCollscan).toBe(false);

      const byResourceIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findByResourceIds({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId]
          })
      });
      expect(byResourceIds.explain.hasStage('IXSCAN')).toBe(true);
      expect(byResourceIds.explain.hasCollscan).toBe(false);

      const byPoint = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.findPermission({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId,
            collaborator: { tmbId }
          })
      });
      expect(byPoint.explain.hasStage('IXSCAN')).toBe(true);
      expect(byPoint.explain.hasCollscan).toBe(false);

      const byBits = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findByResourceIdsWithAnyPermissionBits({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            tmbId,
            groupIds: [groupId],
            orgIds: [],
            permissionMask: ReadRoleVal
          })
      });
      expect(byBits.explain.hasStage('IXSCAN')).toBe(true);
      expect(byBits.explain.hasCollscan).toBe(false);

      const byPage = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findCollaboratorResourcePage({
            teamId,
            collaborator: { tmbId },
            resourceType: PerResourceTypeEnum.collection,
            limit: 10
          })
      });
      expect(byPage.explain.hasStage('IXSCAN')).toBe(true);
      expect(byPage.explain.hasCollscan).toBe(false);

      const deleteByGroup = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () =>
          repo.deleteCollaborator({
            teamId,
            collaborator: { groupId }
          })
      });
      expect(deleteByGroup.explain.usesIndex('fg_rp_team_group')).toBe(true);
      expect(deleteByGroup.explain.hasCollscan).toBe(false);

      const deleteByOrg = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () =>
          repo.deleteCollaborator({
            teamId,
            collaborator: { orgId }
          })
      });
      expect(deleteByOrg.explain.usesIndex('fg_rp_team_org')).toBe(true);
      expect(deleteByOrg.explain.hasCollscan).toBe(false);

      let capturedTeamPipeline: Parameters<typeof model.aggregate>[0] | undefined;
      const aggregateSpy = vi.spyOn(model, 'aggregate');
      try {
        await repo.findDistinctTeamIdsByCollaborator({
          collaborator: { groupId },
          resourceType: PerResourceTypeEnum.collection
        });
        capturedTeamPipeline = aggregateSpy.mock.calls[0]?.[0];
      } finally {
        aggregateSpy.mockRestore();
      }
      expect(capturedTeamPipeline).toBeDefined();
      const byCollaboratorTeams = inspectMongoExplainResult(
        await model.aggregate(capturedTeamPipeline ?? []).explain('executionStats')
      );
      expect(byCollaboratorTeams.hasStage('IXSCAN')).toBe(true);
      expect(byCollaboratorTeams.hasCollscan).toBe(false);

      // 文档权限切换按知识库读取上级授权。混入其他库，避免小表按 _id 全索引扫描也能满足排序。
      const datasetResourceType = PerResourceTypeEnum.dataset;
      await repo.insertResources({
        teamId,
        resourceType: datasetResourceType,
        resources: [
          {
            resourceId,
            collaborators: [tmbId, createEntityId(), createEntityId()].map((memberId) => ({
              tmbId: memberId,
              permission: ReadRoleVal
            }))
          },
          ...Array.from({ length: 64 }, () => ({
            resourceId: createEntityId(),
            collaborators: [{ tmbId, permission: OwnerRoleVal }]
          }))
        ]
      });
      const datasetScope = { teamId, resourceType: datasetResourceType, resourceId, limit: 2 };
      const datasetFirst = await repo.listResourcePage(datasetScope);
      expect(datasetFirst.nextCursor).toBeDefined();
      for (const afterId of [undefined, datasetFirst.nextCursor]) {
        const page = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listResourcePage({ ...datasetScope, afterId })
        });
        expect(page.sort).toEqual({ _id: 1 });
        expect(page.explain.hasCollscan).toBe(false);
        expect(page.explain.hasSort).toBe(false);
        expect(page.explain.usesIndex('fg_rp_dataset_page')).toBe(true);
      }
    } finally {
      await harness.close();
    }
  });

  it('supports bridged Mongo ClientSessions and rejects plain non-transactional session on multi-step writes', async () => {
    const harness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const teamId = createEntityId();
      const resourceId = createEntityId();
      const tmbId = createEntityId();

      await runInTransaction(
        async (tx) => {
          await repo.replaceResource({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId,
            collaborators: [{ tmbId, permission: OwnerRoleVal }],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      );
      expect(
        await repo.findPermission({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId,
          collaborator: { tmbId }
        })
      ).toBe(OwnerRoleVal);

      // 非事务态 ClientSession 可用于单步读写，但多步写契约必须 fail-closed 拒绝
      const plainSession = await harness.client.startSession();
      const plainManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: plainSession
      });
      try {
        expect(
          await repo.findPermission({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId,
            collaborator: { tmbId },
            tx: plainManaged.session
          })
        ).toBe(OwnerRoleVal);

        await expect(
          repo.replaceResource({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId,
            collaborators: [{ tmbId, permission: ReadRoleVal }],
            tx: plainManaged.session
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);

        await expect(
          repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            patches: [],
            tx: plainManaged.session
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      } finally {
        await plainManaged.dispose('committed');
        await plainSession.endSession();
      }

      // 活跃事务态 native ClientSession 可完成多步写并随事务中止回滚
      const activeSession = await harness.client.startSession();
      try {
        await expect(
          activeSession.withTransaction(async () => {
            const bridgedManaged = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await repo.replaceResource({
                teamId,
                resourceType: PerResourceTypeEnum.app,
                resourceId,
                collaborators: [{ tmbId, permission: ReadRoleVal }],
                tx: bridgedManaged.session
              });
              throw new Error('abort native clientSession');
            } finally {
              await bridgedManaged.dispose('aborted');
            }
          })
        ).rejects.toThrow('abort native clientSession');

        expect(
          await repo.findPermission({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId,
            collaborator: { tmbId }
          })
        ).toBe(OwnerRoleVal);
      } finally {
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('preserves explicit null (first upsertCollaborator) vs missing resourceId (replaceTeam) in findByTeam on Mongo', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const nullTrackTeamId = createEntityId();
      const nullTrackTmbId = createEntityId();
      await repo.upsertCollaborator({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: nullTrackTmbId },
        permission: ReadRoleVal
      });
      const afterFirstUpsertByTeam = await repo.findByTeam({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team
      });
      expect(afterFirstUpsertByTeam).toHaveLength(1);
      expect(afterFirstUpsertByTeam[0]).toMatchObject({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team,
        tmbId: nullTrackTmbId,
        permission: ReadRoleVal
      });
      expect(afterFirstUpsertByTeam[0]?.resourceId).toBeUndefined();
      expect(
        await repo.findByResource({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toHaveLength(1);

      // 再次对显式 null 行 upsert 仍保持 findByTeam 可见并更新权限
      await repo.upsertCollaborator({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: nullTrackTmbId },
        permission: WriteRoleVal
      });
      const afterSecondUpsertByTeam = await repo.findByTeam({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team
      });
      expect(afterSecondUpsertByTeam).toHaveLength(1);
      expect(afterSecondUpsertByTeam[0]?.permission).toBe(WriteRoleVal);

      // replaceTeam 重建为缺失 resourceId 态：findByTeam 归 0，findByResource 仍返回 1 行
      await runInTransaction(
        async (tx) => {
          await repo.replaceTeam({
            teamId: nullTrackTeamId,
            collaborators: [{ tmbId: nullTrackTmbId, permission: WriteRoleVal }],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      );
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
      const afterReplaceByResource = await repo.findByResource({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team
      });
      expect(afterReplaceByResource).toHaveLength(1);
      expect(afterReplaceByResource[0]?.permission).toBe(WriteRoleVal);
      expect(afterReplaceByResource[0]?.resourceId).toBeUndefined();

      // 对 replaceTeam 已存在的缺失态行再次 upsert（省略 resourceId）：保留缺失态且权限更新
      await repo.upsertCollaborator({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: nullTrackTmbId },
        permission: ManageRoleVal
      });
      expect(
        await repo.findByTeam({
          teamId: nullTrackTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);
      const afterUpsertOnReplace = await repo.findByResource({
        teamId: nullTrackTeamId,
        resourceType: PerResourceTypeEnum.team
      });
      expect(afterUpsertOnReplace).toHaveLength(1);
      expect(afterUpsertOnReplace[0]?.permission).toBe(ManageRoleVal);
      expect(afterUpsertOnReplace[0]?.resourceId).toBeUndefined();
      expect(Object.hasOwn(afterUpsertOnReplace[0]!, 'resourceId')).toBe(
        Object.hasOwn(afterReplaceByResource[0]!, 'resourceId')
      );
    } finally {
      await harness.close();
    }
  });

  it('converges concurrent team upsertCollaborator E11000 outside tx, maps to DbTransactionConflictError inside tx, and updates legacy missing resourceId rows', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const teamId = createEntityId();
      const legacyTmbId = createEntityId();
      const raceTmbId = createEntityId();
      const txTmbId = createEntityId();
      const rawCollection = harness.client.connection.collection(ResourcePermissionCollectionName);

      // 1. 历史缺失 resourceId 的团队行可被 upsertCollaborator 原地更新
      await rawCollection.insertOne({
        teamId: new Types.ObjectId(teamId),
        resourceType: PerResourceTypeEnum.team,
        tmbId: new Types.ObjectId(legacyTmbId),
        permission: ReadRoleVal
      });
      await repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: legacyTmbId },
        permission: ManageRoleVal
      });
      expect(
        await rawCollection.countDocuments({
          teamId: new Types.ObjectId(teamId),
          resourceType: PerResourceTypeEnum.team,
          tmbId: new Types.ObjectId(legacyTmbId)
        })
      ).toBe(1);
      expect(
        await repo.findPermission({
          teamId,
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: legacyTmbId }
        })
      ).toBe(ManageRoleVal);

      const model = harness.client.connection.models[ResourcePermissionCollectionName];
      expect(model).toBeDefined();
      const makeTeamDuplicateError = () =>
        Object.assign(
          new Error(
            'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_tmbId_1 dup key: { resourceType: "team" }'
          ),
          {
            code: 11000,
            writeErrors: [
              {
                index: 0,
                code: 11000,
                errmsg:
                  'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_tmbId_1 dup key: { resourceType: "team" }'
              }
            ]
          }
        );

      // 2. 非事务团队级 upsert 撞到目标部分唯一索引 E11000 时，经 bulkUpsertChunked 有限重试收敛
      const bulkWriteSpy = vi.spyOn(model!, 'bulkWrite');
      bulkWriteSpy.mockRejectedValueOnce(makeTeamDuplicateError());
      await repo.upsertCollaborator({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: raceTmbId },
        permission: WriteRoleVal
      });
      expect(bulkWriteSpy).toHaveBeenCalledTimes(2);
      expect(
        await repo.findPermission({
          teamId,
          resourceType: PerResourceTypeEnum.team,
          collaborator: { tmbId: raceTmbId }
        })
      ).toBe(WriteRoleVal);
      bulkWriteSpy.mockRestore();

      // 3. 活跃事务内团队级 upsert 撞到目标部分唯一索引 E11000 时，映射为 DbTransactionConflictError（触发外层重试）
      const activeSession = await harness.client.startSession();
      const txSpy = vi.spyOn(model!, 'bulkWrite').mockRejectedValueOnce(makeTeamDuplicateError());
      try {
        await activeSession.withTransaction(async () => {
          const managed = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: activeSession
          });
          try {
            await expect(
              repo.upsertCollaborator({
                teamId,
                resourceType: PerResourceTypeEnum.team,
                collaborator: { tmbId: txTmbId },
                permission: ManageRoleVal,
                tx: managed.session
              })
            ).rejects.toBeInstanceOf(DbTransactionConflictError);
          } finally {
            await managed.dispose('aborted');
          }
        });
      } finally {
        txSpy.mockRestore();
        await activeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('classifies patchResources insert conflicts fail-closed by target unique index, WriteConflict, writeConcernError, and outcome-unknown error', async () => {
    const harness: MongoTestHarness = await createMongoTestHarness({
      collections: [resourcePermissionMongoCollection]
    });
    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const teamId = createEntityId();
      const resourceId = createEntityId();
      const groupId = createEntityId();

      // 触发模型绑定
      await repo.findByResource({ teamId, resourceType: PerResourceTypeEnum.app, resourceId });
      const model = harness.client.connection.models[ResourcePermissionCollectionName];
      expect(model).toBeDefined();

      const runPatchWithInjectedInsertError = async (injectedError: Error): Promise<unknown> => {
        const activeSession = await harness.client.startSession();
        const insertSpy = vi
          .spyOn(model!.collection, 'insertMany')
          .mockRejectedValueOnce(injectedError);
        let caught: unknown;
        try {
          await activeSession.withTransaction(async () => {
            const managed = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: activeSession
            });
            try {
              await repo.patchResources({
                teamId,
                resourceType: PerResourceTypeEnum.app,
                patches: [
                  {
                    resourceId,
                    collaborator: { groupId },
                    action: 'insert',
                    permission: ReadRoleVal
                  }
                ],
                tx: managed.session
              });
            } catch (error) {
              caught = error;
            } finally {
              await managed.dispose('aborted');
            }
          });
        } finally {
          insertSpy.mockRestore();
          await activeSession.endSession();
        }
        return caught;
      };

      // A. 含 writeConcernError 的混杂 11000 严禁误判为可重试 DbTransactionConflictError 或 DbUniqueConflictError
      const mixedWriteConcernError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_groupId_1 dup key: {}'
        ),
        {
          code: 11000,
          writeErrors: [
            {
              index: 0,
              code: 11000,
              errmsg:
                'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_groupId_1 dup key: {}'
            }
          ],
          writeConcernError: { code: 64, errmsg: 'waiting for replication timed out' }
        }
      );
      const mixedResult = await runPatchWithInjectedInsertError(mixedWriteConcernError);
      expect(mixedResult).toBe(mixedWriteConcernError);
      expect(mixedResult).not.toBeInstanceOf(DbTransactionConflictError);
      expect(mixedResult).not.toBeInstanceOf(DbUniqueConflictError);

      // B. 非目标 _id_ 唯一键纯 11000 fail-closed 映射为 DbUniqueConflictError
      const idDuplicateError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: test.resource_permissions index: _id_ dup key: { _id: ObjectId("000000000000000000000001") }'
        ),
        {
          code: 11000,
          writeErrors: [
            {
              index: 0,
              code: 11000,
              errmsg:
                'E11000 duplicate key error collection: test.resource_permissions index: _id_ dup key: { _id: ObjectId("000000000000000000000001") }'
            }
          ]
        }
      );
      const idDuplicateResult = await runPatchWithInjectedInsertError(idDuplicateError);
      expect(idDuplicateResult).toBeInstanceOf(DbUniqueConflictError);
      expect(idDuplicateResult).not.toBeInstanceOf(DbTransactionConflictError);

      // C. 目标协作者唯一索引纯 11000 映射为 DbTransactionConflictError
      const targetDuplicateError = Object.assign(
        new Error(
          'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_groupId_1 dup key: {}'
        ),
        {
          code: 11000,
          writeErrors: [
            {
              index: 0,
              code: 11000,
              errmsg:
                'E11000 duplicate key error collection: test.resource_permissions index: resourceType_1_teamId_1_resourceId_1_groupId_1 dup key: {}'
            }
          ]
        }
      );
      expect(await runPatchWithInjectedInsertError(targetDuplicateError)).toBeInstanceOf(
        DbTransactionConflictError
      );

      // D. 纯 WriteConflict (112) 映射为 DbTransactionConflictError，混杂 writeConcernError 则原样透传
      const pureWriteConflict = Object.assign(new Error('WriteConflict'), {
        code: 112,
        codeName: 'WriteConflict'
      });
      expect(await runPatchWithInjectedInsertError(pureWriteConflict)).toBeInstanceOf(
        DbTransactionConflictError
      );

      const mixedWriteConflict = Object.assign(new Error('WriteConflict with wtimeout'), {
        code: 112,
        codeName: 'WriteConflict',
        writeConcernError: { code: 64, errmsg: 'wtimeout' }
      });
      const mixedWriteConflictResult = await runPatchWithInjectedInsertError(mixedWriteConflict);
      expect(mixedWriteConflictResult).toBe(mixedWriteConflict);
      expect(mixedWriteConflictResult).not.toBeInstanceOf(DbTransactionConflictError);

      // E. 提交结果未知异常原样透传，严禁吞并重试
      const outcomeUnknownError = new DbTransactionOutcomeUnknownError(
        new Error('UnknownTransactionCommitResult')
      );
      expect(await runPatchWithInjectedInsertError(outcomeUnknownError)).toBe(outcomeUnknownError);
    } finally {
      await harness.close();
    }
  });
});

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_LIVE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

describe('ResourcePermissionRepository OceanBase DDL, legacy tolerance, conflict classification, EXPLAIN, and 10k benchmark', () => {
  afterEach(async () => {
    await closeDbRuntime();
    vi.restoreAllMocks();
  });

  it('declares native OceanBase utf8mb4_bin DDL with non-null sentinels, <=63B fg_ indexes, and dual backends', () => {
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `resource_permissions`'
    );
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      "`resource_id` VARBINARY(512) NOT NULL DEFAULT ''"
    );
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).not.toContain('resource_id_is_null');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      "`resource_name` VARBINARY(1020) NOT NULL DEFAULT ''"
    );
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      "`resource_unique_name` VARBINARY(1020) GENERATED ALWAYS AS (IF(LENGTH(`resource_id`) > 0, UNHEX(''), `resource_name`)) STORED NOT NULL"
    );
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain('`permission` BIGINT NOT NULL');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_rp_uniq_res_clb` (`team_id`, `resource_type`, `resource_id`, `collaborator_type`, `collaborator_id`, `resource_unique_name`)'
    );
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain('KEY `fg_rp_team_clb_type_id`');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain('KEY `fg_rp_clb_type_res_team`');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain('KEY `fg_rp_type_res`');
    expect(RESOURCE_PERMISSION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
    expect(coreOceanBaseDdls).toContain(RESOURCE_PERMISSION_OCEANBASE_DDL);

    const backends = createContractBackends({
      mongoCollections: [resourcePermissionMongoCollection],
      oceanBaseTables: [ResourcePermissionTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('classifies OceanBase patchResources insert errors accurately (fg_rp_uniq_res_clb -> DbTransactionConflictError, PRIMARY -> DbUniqueConflictError, 1213/6002 -> DbTransactionConflictError)', async () => {
    const teamId = createEntityId();
    const resourceId = createEntityId();
    const groupId = createEntityId();

    const runMockPatch = async (insertError: Error): Promise<unknown> => {
      await closeDbRuntime();
      const { db } = createMockOceanBaseKysely((compiled) => {
        if (compiled.sql.toLowerCase().includes('insert into')) {
          throw insertError;
        }
        return { rows: [] };
      });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/test',
        oceanBaseExecutorResolver: () => db,
        transactionRunner: async ({ execute }) => {
          const managed = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: db
          });
          try {
            return await execute(managed.session);
          } finally {
            managed.dispose('aborted');
          }
        }
      });

      const repo = injectRepo(ResourcePermissionRepoToken);
      try {
        await runInTransaction(
          async (tx) => {
            await repo.patchResources({
              teamId,
              resourceType: PerResourceTypeEnum.app,
              patches: [
                {
                  resourceId,
                  collaborator: { groupId },
                  action: 'insert',
                  permission: ReadRoleVal
                }
              ],
              tx
            });
          },
          { repos: [ResourcePermissionRepoToken], maxConflictRetries: 0 }
        );
        return undefined;
      } catch (error) {
        return error;
      } finally {
        await closeDbRuntime();
      }
    };

    const dupBizKey = Object.assign(new Error("Duplicate entry 'x' for key 'fg_rp_uniq_res_clb'"), {
      errno: 1062,
      code: 'ER_DUP_ENTRY',
      sqlMessage: "Duplicate entry 'x' for key 'fg_rp_uniq_res_clb'"
    });
    expect(await runMockPatch(dupBizKey)).toBeInstanceOf(DbTransactionConflictError);

    const dupPrimary = Object.assign(new Error("Duplicate entry 'y' for key 'PRIMARY'"), {
      errno: 1062,
      code: 'ER_DUP_ENTRY',
      sqlMessage: "Duplicate entry 'y' for key 'PRIMARY'"
    });
    const pkErr = await runMockPatch(dupPrimary);
    expect(pkErr).toBeInstanceOf(DbUniqueConflictError);
    expect(pkErr).not.toBeInstanceOf(DbTransactionConflictError);

    const deadlockErr = Object.assign(new Error('Deadlock found when trying to get lock'), {
      errno: 1213,
      code: 'ER_LOCK_DEADLOCK'
    });
    expect(await runMockPatch(deadlockErr)).toBeInstanceOf(DbTransactionConflictError);

    const obTransient = Object.assign(new Error('OB transaction conflict'), { errno: 6002 });
    expect(await runMockPatch(obTransient)).toBeInstanceOf(DbTransactionConflictError);

    const outcomeUnknown = new DbTransactionOutcomeUnknownError(new Error('6225 unknown commit'));
    expect(await runMockPatch(outcomeUnknown)).toBe(outcomeUnknown);

    // 点读遇损坏 permission 字符串 Fail-Fast 抛 DbRecordCorruptedError
    const { db: corruptDb } = createMockOceanBaseKysely(() => ({
      rows: [{ _id: createEntityId(), permission: 'corrupted-not-a-number' }]
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/test',
      oceanBaseExecutorResolver: () => corruptDb
    });
    const corruptRepo = injectRepo(ResourcePermissionRepoToken);
    await expect(
      corruptRepo.findPermission({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        collaborator: { groupId }
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
  });

  it('bounds SQL bind parameters to <= 1500 across multi-branch ORxIN, multi-dim, and tuple-patch queries', async () => {
    await closeDbRuntime();
    const paramCounts: number[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      paramCounts.push(compiled.parameters.length);
      return { rows: [], numAffectedRows: BigInt(1) };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/test',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => {
        const managed = createManagedDbSession({
          dialect: 'oceanbase',
          datasource: 'main',
          nativeTx: db
        });
        try {
          return await execute(managed.session);
        } finally {
          managed.dispose('aborted');
        }
      }
    });

    const repo = injectRepo(ResourcePermissionRepoToken);
    const teamId = createEntityId();
    const resourceIds = Array.from({ length: 1_000 }, () => createEntityId());
    const tmbIds = Array.from({ length: 600 }, () => createEntityId());
    const groupIds = Array.from({ length: 600 }, () => createEntityId());
    const orgIds = Array.from({ length: 600 }, () => createEntityId());
    const collaborators = [
      ...tmbIds.map((id) => ({ tmbId: id })),
      ...groupIds.map((id) => ({ groupId: id })),
      ...orgIds.map((id) => ({ orgId: id }))
    ];

    await repo.findByResourceIdsAndCollaborators({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds,
      collaborators
    });
    await repo.findByResourceIdsWithAnyPermissionBits({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds,
      tmbId: tmbIds[0],
      groupIds,
      orgIds,
      permissionMask: ReadRoleVal
    });
    await repo.findDistinctResourceIdsWithAnyPermissionBits({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds,
      tmbId: tmbIds[0],
      groupIds,
      orgIds,
      permissionMask: ReadRoleVal
    });
    await repo.listByTeamAndTmbs({
      teamId,
      tmbIds: [...tmbIds, ...groupIds],
      resourceTypes: [PerResourceTypeEnum.app, PerResourceTypeEnum.dataset],
      resourceIds
    });
    await repo.deleteByResourceIdsForTeams({
      teamIds: [...tmbIds, ...groupIds],
      resourceType: PerResourceTypeEnum.collection,
      resourceIds
    });
    await runInTransaction(
      async (tx) => {
        await repo.patchResources({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          patches: resourceIds.map((resId) => ({
            resourceId: resId,
            collaborator: { tmbId: tmbIds[0]! },
            action: 'delete' as const
          })),
          tx
        });
      },
      { repos: [ResourcePermissionRepoToken] }
    );

    expect(paramCounts.length).toBeGreaterThan(6);
    expect(Math.max(...paramCounts)).toBeLessThanOrEqual(1_500);
  });

  it('handles legacy resourceName / non-24-hex resourceId, corrupted row tolerance, live EXPLAIN plans, and 10k-node subtree inheritance benchmark on live OceanBase', async () => {
    if (REQUIRE_LIVE_OB && LIVE_OB_URI.length === 0) {
      throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: [ResourcePermissionTableName],
      ddls: [RESOURCE_PERMISSION_OCEANBASE_DDL]
    });

    try {
      const repo = injectRepo(ResourcePermissionRepoToken);
      const executor = getOceanBaseExecutor<ResourcePermissionDatabase>();

      // 1. 历史 resourceName、非 24-hex resource_id 及损坏行容忍度（点读 Fail-Fast / 列表跳过 / 游标不死循环）
      const legacyTeamId = createEntityId();
      const legacyTmbId = createEntityId();
      const corruptTmbId = createEntityId();
      const pageTmbId = createEntityId();
      const validColId = createEntityId();
      const tailColId = createEntityId();

      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.model,
          resource_id: Buffer.alloc(0),
          resource_name: Buffer.from('legacy-gpt-4', 'utf8'),
          collaborator_type: 'tmb',
          collaborator_id: legacyTmbId,
          permission: ReadRoleVal
        }
      });
      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.model,
          resource_id: Buffer.from('model-with-manage', 'utf8'),
          resource_name: Buffer.alloc(0),
          collaborator_type: 'tmb',
          collaborator_id: legacyTmbId,
          permission: ManagePermissionVal
        }
      });
      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.team,
          resource_id: Buffer.alloc(0),
          resource_name: Buffer.alloc(0),
          collaborator_type: 'invalid_type',
          collaborator_id: corruptTmbId,
          permission: ReadRoleVal
        }
      });
      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.collection,
          resource_id: Buffer.from(validColId, 'utf8'),
          resource_name: Buffer.alloc(0),
          collaborator_type: 'tmb',
          collaborator_id: pageTmbId,
          permission: ReadRoleVal
        }
      });
      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.collection,
          resource_id: Buffer.from('corrupted-not-entity-id', 'utf8'),
          resource_name: Buffer.alloc(0),
          collaborator_type: 'tmb',
          collaborator_id: pageTmbId,
          permission: ReadRoleVal
        }
      });
      await harness.insertRawRow({
        table: ResourcePermissionTableName,
        row: {
          _id: createEntityId(),
          team_id: legacyTeamId,
          resource_type: PerResourceTypeEnum.collection,
          resource_id: Buffer.from(tailColId, 'utf8'),
          resource_name: Buffer.alloc(0),
          collaborator_type: 'tmb',
          collaborator_id: pageTmbId,
          permission: ReadRoleVal
        }
      });

      const legacyModelRows = await repo.findByTeam({
        teamId: legacyTeamId,
        resourceType: PerResourceTypeEnum.model
      });
      expect(legacyModelRows.map((r) => r.resourceName)).toContain('legacy-gpt-4');
      expect(
        legacyModelRows.find((r) => r.resourceName === 'legacy-gpt-4')?.resourceId
      ).toBeUndefined();

      expect(
        await repo.findDistinctResourceIdsByCollaborators({
          teamId: legacyTeamId,
          resourceType: PerResourceTypeEnum.model,
          tmbId: legacyTmbId,
          roleMask: ManagePermissionVal,
          bitMatchMode: 'any'
        })
      ).toEqual(['model-with-manage']);

      // 列表读跳过非法 collaborator_type 脏行
      expect(
        await repo.findByResource({
          teamId: legacyTeamId,
          resourceType: PerResourceTypeEnum.team
        })
      ).toEqual([]);

      // 游标分页遇中间脏 resource_id 仍以物理 _id 推进至末行
      const page1 = await repo.findCollaboratorResourcePage({
        teamId: legacyTeamId,
        collaborator: { tmbId: pageTmbId },
        resourceType: PerResourceTypeEnum.collection,
        limit: 2
      });
      expect(page1.items.map((item) => item.resourceId)).toEqual([validColId]);
      expect(page1.nextCursor).toBeDefined();
      const page2 = await repo.findCollaboratorResourcePage({
        teamId: legacyTeamId,
        collaborator: { tmbId: pageTmbId },
        resourceType: PerResourceTypeEnum.collection,
        afterId: page1.nextCursor,
        limit: 2
      });
      expect(page2.items.map((item) => item.resourceId)).toEqual([tailColId]);
      expect(page2.nextCursor).toBeUndefined();

      // 2. 写入多租户噪声数据 + ANALYZE TABLE 并用 createOceanBaseExplainCapture 捕获仓储真实 SQL（零 TABLE FULL SCAN）
      const hotTeamId = createEntityId();
      const hotTmbId = createEntityId();
      const hotAltTmbId = createEntityId();
      const hotGroupId = createEntityId();
      const hotOrgId = createEntityId();
      const hotAltOrgId = createEntityId();
      const hotResourceId = createEntityId();
      const hotSecondResourceId = createEntityId();
      const hotThirdResourceId = createEntityId();
      const hotFourthResourceId = createEntityId();
      const hotOrgResourceId = createEntityId();
      const hotAppResourceId = createEntityId();
      const hotDatasetResourceId = createEntityId();

      await repo.insertResources({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.dataset,
        resources: [
          {
            resourceId: hotDatasetResourceId,
            collaborators: [hotTmbId, createEntityId(), createEntityId()].map((memberId) => ({
              tmbId: memberId,
              permission: ReadRoleVal
            }))
          },
          ...Array.from({ length: 64 }, () => ({
            resourceId: createEntityId(),
            collaborators: [{ tmbId: hotTmbId, permission: OwnerRoleVal }]
          }))
        ]
      });

      await repo.insertResources({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resources: Array.from({ length: 200 }, (_, i) => ({
          resourceId:
            i === 0
              ? hotResourceId
              : i === 1
                ? hotSecondResourceId
                : i === 2
                  ? hotThirdResourceId
                  : i === 3
                    ? hotFourthResourceId
                    : createEntityId(),
          collaborators: [
            { tmbId: hotTmbId, permission: ReadRoleVal },
            { groupId: hotGroupId, permission: WriteRoleVal }
          ]
        }))
      });
      await repo.insertResources({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resources: [
          {
            resourceId: hotOrgResourceId,
            collaborators: [{ orgId: hotOrgId, permission: ReadRoleVal }]
          }
        ]
      });
      await repo.upsertCollaborator({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: hotTmbId },
        permission: ReadRoleVal
      });
      await repo.insertResources({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.app,
        resources: [
          {
            resourceId: hotAppResourceId,
            collaborators: [
              { tmbId: hotTmbId, permission: ReadRoleVal },
              { orgId: hotOrgId, permission: WriteRoleVal }
            ]
          }
        ]
      });
      for (let t = 0; t < 10; t += 1) {
        await repo.insertResources({
          teamId: createEntityId(),
          resourceType: PerResourceTypeEnum.app,
          resources: Array.from({ length: 25 }, () => ({
            resourceId: createEntityId(),
            collaborators: [{ tmbId: createEntityId(), permission: ReadRoleVal }]
          }))
        });
      }
      await sql`ANALYZE TABLE \`resource_permissions\``.execute(executor);

      const explainCapture = createOceanBaseExplainCapture({
        executor,
        repoToken: ResourcePermissionRepoToken
      });

      const hotAppRows = await repo.findByResource({
        teamId: hotTeamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: hotAppResourceId
      });
      const hotAppTmbRow = hotAppRows.find((row) => row.tmbId === hotTmbId)!;
      const hotAppOrgRow = hotAppRows.find((row) => row.orgId === hotOrgId)!;

      // 捕获全部真实非事务读查询（含第 1 页与第 2 页真实 _id > afterId 游标分支）
      const readQueries = await explainCapture.captureNonTx(async () => {
        expect(
          await repo.findByResource({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId: hotResourceId
          })
        ).toHaveLength(2);
        expect(
          await repo.findByResource({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.team
          })
        ).toHaveLength(1);
        expect(
          await repo.findByResourceIds({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotResourceId, hotSecondResourceId]
          })
        ).toHaveLength(4);
        expect(
          await repo.findByResourceIdsAndCollaborators({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotResourceId, hotSecondResourceId],
            collaborators: [{ tmbId: hotTmbId }, { groupId: hotGroupId }]
          })
        ).toHaveLength(4);
        expect(
          await repo.findByResourceIdsWithAnyPermissionBits({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotResourceId, hotSecondResourceId],
            tmbId: hotTmbId,
            groupIds: [hotGroupId],
            orgIds: [hotOrgId],
            permissionMask: ReadRoleVal
          })
        ).toHaveLength(2);
        expect(
          await repo.findDistinctResourceIdsWithAnyPermissionBits({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotResourceId, hotSecondResourceId],
            tmbId: hotTmbId,
            groupIds: [hotGroupId],
            orgIds: [hotOrgId],
            permissionMask: ReadRoleVal
          })
        ).toHaveLength(2);
        expect(
          await repo.findDistinctResourceIdsByCollaborators({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            tmbId: hotTmbId,
            roleMask: ReadRoleVal,
            bitMatchMode: 'any'
          })
        ).toHaveLength(200);
        expect(
          (
            await repo.findByTeam({
              teamId: hotTeamId,
              resourceType: PerResourceTypeEnum.collection
            })
          ).length
        ).toBe(401);
        expect(
          await repo.findPermission({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId: hotResourceId,
            collaborator: { tmbId: hotTmbId }
          })
        ).toBe(ReadRoleVal);
        expect(
          await repo.findByCollaborators({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId: hotResourceId,
            collaborators: [{ tmbId: hotTmbId }]
          })
        ).toHaveLength(1);
        const explainPage1 = await repo.findCollaboratorResourcePage({
          teamId: hotTeamId,
          collaborator: { tmbId: hotTmbId },
          resourceType: PerResourceTypeEnum.collection,
          limit: 2
        });
        expect(explainPage1.items).toHaveLength(2);
        expect(explainPage1.nextCursor).toBeDefined();
        const explainPage2 = await repo.findCollaboratorResourcePage({
          teamId: hotTeamId,
          collaborator: { tmbId: hotTmbId },
          resourceType: PerResourceTypeEnum.collection,
          afterId: explainPage1.nextCursor,
          limit: 2
        });
        expect(explainPage2.items).toHaveLength(2);
        const explainResPage1 = await repo.listResourcePage({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.dataset,
          resourceId: hotDatasetResourceId,
          limit: 2
        });
        expect(explainResPage1.items).toHaveLength(2);
        expect(explainResPage1.nextCursor).toBeDefined();
        const explainResPage2 = await repo.listResourcePage({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.dataset,
          resourceId: hotDatasetResourceId,
          afterId: explainResPage1.nextCursor,
          limit: 2
        });
        expect(explainResPage2.items).toHaveLength(1);
        expect(
          await repo.listByTeamAndTmbs({
            teamId: hotTeamId,
            tmbIds: [hotTmbId],
            resourceTypes: [PerResourceTypeEnum.collection],
            resourceIds: [hotResourceId, hotSecondResourceId]
          })
        ).toHaveLength(2);
        expect(await repo.listOrgRowsByTeam({ teamId: hotTeamId })).toHaveLength(2);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { tmbId: hotTmbId },
            resourceType: PerResourceTypeEnum.collection
          })
        ).toEqual([hotTeamId]);
        expect(
          await repo.findDistinctTeamIdsByCollaborator({
            collaborator: { tmbId: hotTmbId },
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotResourceId, hotSecondResourceId]
          })
        ).toEqual([hotTeamId]);
      });

      expect(readQueries.some((q) => q.sql.includes('`_id` >'))).toBe(true);
      expect(readQueries.some((q) => q.sql.includes('OCTET_LENGTH(`resource_name`) > 0'))).toBe(
        true
      );

      // 捕获回滚事务内的全部真实 UPDATE / DELETE SQL（命中真实数据行，完成后由哨兵自动回滚）
      const writeQueries = await explainCapture.captureRolledBackTx(async (tx) => {
        await repo.patchResources({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          patches: [
            {
              resourceId: hotResourceId,
              collaborator: { tmbId: hotTmbId },
              action: 'update',
              permission: ReadRoleVal | WriteRoleVal
            },
            {
              resourceId: hotResourceId,
              collaborator: { groupId: hotGroupId },
              action: 'delete'
            }
          ],
          tx
        });
        await repo.patchResources({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          patches: [
            {
              resourceId: hotSecondResourceId,
              collaborator: { tmbId: hotTmbId },
              action: 'update',
              permission: ManagePermissionVal
            },
            {
              resourceId: hotThirdResourceId,
              collaborator: { tmbId: hotTmbId },
              action: 'update',
              permission: ManagePermissionVal
            },
            {
              resourceId: hotSecondResourceId,
              collaborator: { groupId: hotGroupId },
              action: 'delete'
            },
            {
              resourceId: hotThirdResourceId,
              collaborator: { groupId: hotGroupId },
              action: 'delete'
            }
          ],
          tx
        });
        await repo.applyRowMutations({
          teamId: hotTeamId,
          operations: [
            {
              action: 'updatePermission',
              id: hotAppTmbRow._id,
              permission: ReadRoleVal | WriteRoleVal
            },
            {
              action: 'reassignTmb',
              id: hotAppTmbRow._id,
              tmbId: hotAltTmbId,
              permission: ManagePermissionVal
            },
            {
              action: 'reassignOrg',
              id: hotAppOrgRow._id,
              orgId: hotAltOrgId
            },
            {
              action: 'delete',
              id: hotAppOrgRow._id
            }
          ],
          tx
        });
        await repo.replaceResource({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: hotFourthResourceId,
          collaborators: [{ tmbId: hotTmbId, permission: ReadRoleVal }],
          tx
        });
        await repo.replaceResources({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          resources: [
            {
              resourceId: hotFourthResourceId,
              collaborators: [{ tmbId: hotTmbId, permission: WriteRoleVal }]
            }
          ],
          tx
        });
        await repo.replaceTeam({
          teamId: hotTeamId,
          collaborators: [{ tmbId: hotTmbId, permission: WriteRoleVal }],
          tx
        });
        await repo.deleteByResource({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: hotResourceId,
          tx
        });
        expect(
          await repo.deleteByResources({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.dataset,
            resourceIds: [hotDatasetResourceId],
            limit: 2,
            tx
          })
        ).toBe(2);
        expect(
          await repo.deleteByResources({
            teamId: hotTeamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [hotSecondResourceId, hotThirdResourceId],
            limit: 2,
            tx
          })
        ).toBe(2);
        await repo.deleteByResources({
          teamId: hotTeamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: [hotSecondResourceId, hotThirdResourceId],
          tx
        });
        await repo.deleteByResourceIdsForTeams({
          teamIds: [hotTeamId],
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: [hotFourthResourceId],
          tx
        });
        await repo.deleteByResourceIdsAcrossTeams({
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: [hotOrgResourceId],
          tx
        });
        await repo.deleteCollaborator({
          collaborator: { tmbId: hotTmbId },
          tx
        });
        await repo.deleteCollaborator({
          teamId: hotTeamId,
          collaborator: { tmbId: hotAltTmbId },
          excludeResourceType: [PerResourceTypeEnum.team],
          resourceIds: [hotAppResourceId],
          tx
        });
        await repo.deleteByTeam({
          teamId: hotTeamId,
          tx
        });
      });

      const readPlans = await explainCapture.explainQueries(readQueries);
      const writePlans = await explainCapture.explainQueries(writeQueries);
      expect(readPlans.length).toBeGreaterThanOrEqual(16);
      expect(writePlans.some((entry) => /^\s*update\b/i.test(entry.sql))).toBe(true);
      expect(writePlans.some((entry) => /^\s*delete\b/i.test(entry.sql))).toBe(true);

      const allPlans = [...readPlans, ...writePlans];
      expect(allPlans.length).toBeGreaterThanOrEqual(30);
      for (const entry of allPlans) {
        expect(
          entry.plan,
          `Unexpected TABLE FULL SCAN for SQL:\n${entry.sql}\n${entry.plan}`
        ).not.toMatch(/TABLE FULL SCAN/i);
        expect(
          entry.plan,
          `Expected PRIMARY (range_key([resource_permissions._id])) or fg_rp_* index for SQL:\n${entry.sql}\n${entry.plan}`
        ).toMatch(
          /(?:range_key\(\[resource_permissions\._id\]\)|fg_rp_(?:uniq_res_clb|team_clb_type_id|clb_type_res_team|team_type_res_id|type_res))/
        );
      }

      const page2Plan = readPlans.find(
        (entry) => entry.sql.includes('`_id` >') && entry.sql.includes('`collaborator_type`')
      );
      expect(page2Plan?.plan).toContain('fg_rp_team_clb_type_id');
      const listResPagePlans = readPlans.filter(
        (entry) =>
          entry.sql.includes('`team_id` =') &&
          entry.sql.includes('`resource_type` =') &&
          entry.sql.includes('`resource_id` =') &&
          entry.sql.includes('order by `_id` asc')
      );
      expect(listResPagePlans).toHaveLength(2);
      for (const planEntry of listResPagePlans) {
        expect(planEntry.plan).toContain('fg_rp_team_type_res_id');
        expect(planEntry.plan).not.toMatch(/TABLE FULL SCAN/i);
      }
      const deleteLimitPlans = writePlans.filter(
        (entry) => /^\s*delete\b/i.test(entry.sql) && /\blimit\b/i.test(entry.sql)
      );
      expect(deleteLimitPlans).toHaveLength(2);
      for (const planEntry of deleteLimitPlans) {
        expect(planEntry.plan).toContain('fg_rp_team_type_res_id');
        expect(planEntry.plan).not.toMatch(/TABLE FULL SCAN/i);
      }
      const findByTeamPlan = readPlans.find((entry) =>
        entry.sql.includes('OCTET_LENGTH(`resource_name`) > 0')
      );
      expect(findByTeamPlan?.plan).toContain('fg_rp_team_type_res_id');
      const acrossTeamsDelPlan = writePlans.find(
        (entry) =>
          /^\s*delete\b/i.test(entry.sql) &&
          !entry.sql.includes('`team_id`') &&
          !entry.sql.includes('`collaborator_type`')
      );
      expect(acrossTeamsDelPlan?.plan).toContain('fg_rp_type_res');
      const applyRowMutPlan = writePlans.find(
        (entry) => /^\s*update\b/i.test(entry.sql) && entry.sql.includes('`_id` =')
      );
      expect(applyRowMutPlan?.plan).toContain('range_key([resource_permissions._id])');

      // 3. 10,000 节点子树继承批量写、位掩码鉴权与事务补丁实库基准
      const benchTeamId = createEntityId();
      const benchTmbId = createEntityId();
      const subtreeIds = Array.from({ length: 10_000 }, () => createEntityId());

      const startMs = Date.now();
      const inserted = await repo.insertResources({
        teamId: benchTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resources: subtreeIds.map((id) => ({
          resourceId: id,
          collaborators: [{ tmbId: benchTmbId, permission: ReadRoleVal }]
        }))
      });
      expect(inserted).toBe(10_000);

      await runInTransaction(
        async (tx) => {
          await repo.patchResources({
            teamId: benchTeamId,
            resourceType: PerResourceTypeEnum.collection,
            patches: subtreeIds.map((id) => ({
              resourceId: id,
              collaborator: { tmbId: benchTmbId },
              action: 'update' as const,
              permission: ReadRoleVal | WriteRoleVal
            })),
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      );

      const matched = await repo.findDistinctResourceIdsWithAnyPermissionBits({
        teamId: benchTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: subtreeIds,
        tmbId: benchTmbId,
        groupIds: [],
        orgIds: [],
        permissionMask: WriteRoleVal
      });
      expect(matched).toHaveLength(10_000);
      expect(Date.now() - startMs).toBeLessThan(30_000);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('rejects whitespace-padded and unsafe BIGINT permission strings via parseOceanBaseIntegerColumn', async () => {
    const teamId = createEntityId();
    const resourceId = createEntityId();
    const tmbId = createEntityId();
    const rowBase = {
      team_id: teamId,
      resource_type: PerResourceTypeEnum.app,
      resource_id: resourceId,
      resource_name: '',
      collaborator_type: 'tmb',
      collaborator_id: tmbId
    };

    const mockRows: Array<Record<string, unknown>> = [];
    const mockOb = createMockOceanBaseKysely(() => ({ rows: mockRows }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: async ({ execute }) => execute(mockOb.db)
      });
      const repo = injectRepo(ResourcePermissionRepoToken);

      for (const badPermission of [' 42 ', '9007199254740993']) {
        mockRows.splice(0, mockRows.length, {
          ...rowBase,
          _id: createEntityId(),
          permission: badPermission
        });

        await expect(
          repo.findPermission({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId,
            collaborator: { tmbId }
          })
        ).rejects.toThrow(DbRecordCorruptedError);

        await expect(
          repo.findByResource({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId
          })
        ).resolves.toEqual([]);
      }
    } finally {
      warnSpy.mockRestore();
      await closeDbRuntime();
    }
  });
});
