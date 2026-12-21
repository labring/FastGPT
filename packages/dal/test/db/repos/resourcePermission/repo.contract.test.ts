import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import {
  ResourcePermissionCollectionName,
  resourcePermissionMongoCollection,
  type ResourcePermissionMongoDoc
} from '../../../../db/repos/resourcePermission/mongo/schema';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { ResourcePermissionValueWriteSchema } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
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

describe.each(createContractBackends({ mongoCollections: [resourcePermissionMongoCollection] }))(
  'ResourcePermissionRepository contract (%s backend)',
  (backend) => {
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

      // 游标不重复返回上一页，分批删除只消费限定条数。
      const scope = {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: createEntityId()
      };
      await repo.upsertResourceCollaborators({
        ...scope,
        entries: [1, 2, 3].map(() => ({
          resourceId: scope.resourceId,
          collaborator: { tmbId: createEntityId() },
          permission: OwnerRoleVal
        }))
      });
      const first = await repo.listResourcePage({ ...scope, limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.nextCursor).toBe(first.items[1]._id);
      const last = await repo.listResourcePage({ ...scope, afterId: first.nextCursor, limit: 2 });
      expect(last.items).toHaveLength(1);
      expect(last.nextCursor).toBeUndefined();
      const ids = [...first.items, ...last.items].map((row) => row._id);
      expect(ids).toEqual([...new Set(ids)].sort());
      const batch = { ...scope, resourceIds: [scope.resourceId], limit: 2 };
      expect(await repo.deleteByResources(batch)).toBe(2);
      expect(await repo.findByResource(scope)).toHaveLength(1);
      expect(await repo.deleteByResources(batch)).toBe(1);
      expect(await repo.findByResource(scope)).toEqual([]);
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
      expect(
        await repo.findByTeam({ teamId, resourceType: PerResourceTypeEnum.collection })
      ).toEqual([]);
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
      expect(
        ResourcePermissionValueWriteSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success
      ).toBe(false);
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
  }
);

describe('ResourcePermissionRepository Mongo-specific behavior, legacy upgrade, hybrid mode, and IXSCAN verification', () => {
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
        expectedCreatedIndexNames: ['fg_rp_dataset_page', 'fg_rp_team_group', 'fg_rp_team_org']
      });

      // _id_ + 15 条存量冻结索引 + 2 条协作主体索引 + 1 条知识库授权分页索引
      expect(liveIndexes).toHaveLength(19);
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
      const resourceType = PerResourceTypeEnum.dataset;
      await repo.insertResources({
        teamId,
        resourceType,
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
      const scope = { teamId, resourceType, resourceId, limit: 2 };
      const first = await repo.listResourcePage(scope);
      expect(first.nextCursor).toBeDefined();
      for (const afterId of [undefined, first.nextCursor]) {
        const page = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listResourcePage({ ...scope, afterId })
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

  it('supports bridged Mongo ClientSessions, rejects plain non-transactional session on multi-step writes, and enforces hybrid OceanBase+Mongo tx isolation', async () => {
    await runPhase1AHybridVerification({
      collections: [resourcePermissionMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(ResourcePermissionRepoToken);
        const teamId = createEntityId();
        const resourceId = createEntityId();
        const tmbId = createEntityId();

        // 1. 混合模式下 runInTransaction(..., { repos: [ResourcePermissionRepoToken] }) 自动路由到 Mongo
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

        // 2. 混合模式下传 OceanBase 事务 tx，即使空输入早退也必须 fail-closed
        await assertRejectsOceanBaseTx((tx) =>
          repo.listResourcePage({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: 'bad-id',
            limit: 2,
            tx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByResourceIds({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceIds: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceIds: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.replaceResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resources: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            patches: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.applyRowMutations({
            teamId,
            operations: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findDistinctTeamIdsByCollaborator({
            collaborator: { tmbId: 'invalid-oid' },
            resourceType: PerResourceTypeEnum.model,
            tx: obTx
          })
        );

        // 3. 混合模式下误传 log 数据源事务必须 fail-closed
        await expect(
          runInTransaction(
            async (logTx) =>
              repo.findByResource({
                teamId,
                resourceType: PerResourceTypeEnum.app,
                resourceId,
                tx: logTx
              }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(DbConfigurationError);

        // 4. 非事务态 ClientSession 可用于单步读写，但多步写契约必须 fail-closed 拒绝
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

        // 5. 活跃事务态 native ClientSession 可完成多步写并随事务中止回滚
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
      }
    });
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

  it('fails closed across all repository operations in Phase 1A pure OceanBase mode', async () => {
    const repo = injectRepo(ResourcePermissionRepoToken);
    const id = createEntityId();
    const fakeTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });

    try {
      await assertPhase1APureOceanBaseFailClosed({
        invocations: [
          () =>
            repo.findByResource({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceId: id
            }),
          () => repo.findByTeam({ teamId: id, resourceType: PerResourceTypeEnum.app }),
          () =>
            repo.findByResourceIds({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceIds: [id]
            }),
          () =>
            repo.findByResourceIdsAndCollaborators({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceIds: [id],
              collaborators: [{ tmbId: id }]
            }),
          () =>
            repo.findByCollaborators({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              collaborators: [{ tmbId: id }]
            }),
          () =>
            repo.findPermission({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceId: id,
              collaborator: { tmbId: id }
            }),
          () =>
            repo.findDistinctResourceIdsByCollaborators({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              tmbId: id
            }),
          () =>
            repo.findByResourceIdsWithAnyPermissionBits({
              teamId: id,
              resourceType: PerResourceTypeEnum.collection,
              resourceIds: [id],
              tmbId: id,
              groupIds: [],
              orgIds: [],
              permissionMask: ReadRoleVal
            }),
          () =>
            repo.findDistinctResourceIdsWithAnyPermissionBits({
              teamId: id,
              resourceType: PerResourceTypeEnum.collection,
              resourceIds: [id],
              tmbId: id,
              groupIds: [],
              orgIds: [],
              permissionMask: ReadRoleVal
            }),
          () =>
            repo.findCollaboratorResourcePage({
              teamId: id,
              collaborator: { tmbId: id },
              resourceType: PerResourceTypeEnum.collection,
              limit: 10
            }),
          () => repo.listByTeamAndTmbs({ teamId: id, tmbIds: [id] }),
          () => repo.listOrgRowsByTeam({ teamId: id }),
          () =>
            repo.upsertCollaborator({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceId: id,
              collaborator: { tmbId: id },
              permission: ReadRoleVal
            }),
          () =>
            repo.upsertResourceCollaborators({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              entries: [{ resourceId: id, collaborator: { tmbId: id }, permission: ReadRoleVal }]
            }),
          () =>
            repo.insertResources({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resources: [
                { resourceId: id, collaborators: [{ tmbId: id, permission: ReadRoleVal }] }
              ]
            }),
          () =>
            repo.replaceResource({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceId: id,
              collaborators: [{ tmbId: id, permission: ReadRoleVal }],
              tx: fakeTx.session
            }),
          () =>
            repo.replaceResources({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resources: [{ resourceId: id, collaborators: [] }],
              tx: fakeTx.session
            }),
          () =>
            repo.replaceTeam({
              teamId: id,
              collaborators: [{ tmbId: id, permission: ManageRoleVal }],
              tx: fakeTx.session
            }),
          () =>
            repo.patchResources({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              patches: [],
              tx: fakeTx.session
            }),
          () =>
            repo.applyRowMutations({
              teamId: id,
              operations: [],
              tx: fakeTx.session
            }),
          () =>
            repo.findDistinctTeamIdsByCollaborator({
              collaborator: { tmbId: id },
              resourceType: PerResourceTypeEnum.model
            }),
          () =>
            repo.deleteCollaborator({
              teamId: id,
              collaborator: { tmbId: id },
              resourceType: PerResourceTypeEnum.app
            }),
          () =>
            repo.deleteByResource({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceId: id
            }),
          () =>
            repo.deleteByResources({
              teamId: id,
              resourceType: PerResourceTypeEnum.app,
              resourceIds: [id]
            }),
          () =>
            repo.deleteByResourceIdsForTeams({
              teamIds: [id],
              resourceType: PerResourceTypeEnum.collection,
              resourceIds: [id]
            }),
          () =>
            repo.deleteByResourceIdsAcrossTeams({
              resourceType: PerResourceTypeEnum.model,
              resourceIds: [id]
            }),
          () => repo.deleteByTeam({ teamId: id })
        ]
      });
    } finally {
      await fakeTx.dispose('aborted');
    }
  });
});
