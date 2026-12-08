import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  ManagePermissionVal,
  ManageRoleVal,
  NullRoleVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  AppRolePerMap,
  AppReadChatLogRoleVal
} from '@fastgpt/global/support/permission/app/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { resourcePermissionRepo } from '@fastgpt/service/support/permission/repository/resourcePermissionRepo';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const objectId = () => new Types.ObjectId();

describe('resourcePermissionRepo resource filters', () => {
  const teamId = objectId();

  beforeEach(async () => {
    await MongoResourcePermission.deleteMany({});
  });

  it('matches team permissions stored with null or missing resourceId', async () => {
    const nullResourceIdTmbId = objectId();
    const missingResourceIdTmbId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        tmbId: nullResourceIdTmbId,
        resourceType: PerResourceTypeEnum.team,
        resourceId: null,
        permission: ManagePermissionVal
      },
      {
        teamId,
        tmbId: missingResourceIdTmbId,
        resourceType: PerResourceTypeEnum.team,
        permission: ManagePermissionVal
      }
    ]);

    await expect(
      resourcePermissionRepo.findOne({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: String(nullResourceIdTmbId) }
      })
    ).resolves.toMatchObject({ permission: ManagePermissionVal });

    await expect(
      resourcePermissionRepo.findOne({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team,
        collaborator: { tmbId: String(missingResourceIdTmbId) }
      })
    ).resolves.toMatchObject({ permission: ManagePermissionVal });
  });

  it('ignores invalid collaborator IDs without triggering ObjectId casting errors', async () => {
    const groupId = objectId();
    await MongoResourcePermission.collection.insertOne({
      teamId,
      resourceType: PerResourceTypeEnum.team,
      resourceId: null,
      groupId,
      permission: ManagePermissionVal
    });

    await expect(
      resourcePermissionRepo.findByCollaborators({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team,
        collaborators: [{ groupId: 'undefined' }]
      })
    ).resolves.toEqual([]);

    await expect(
      resourcePermissionRepo.findByCollaborators({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team,
        collaborators: [{ groupId: 'undefined' }, { groupId: String(groupId) }]
      })
    ).resolves.toHaveLength(1);
  });

  it('finds both resourceId and legacy resourceName rows by team', async () => {
    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: objectId(),
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.model,
        resourceName: 'legacy-model',
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.model,
        permission: ReadPermissionVal
      }
    ]);

    const permissions = await resourcePermissionRepo.findByTeam({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.model
    });

    expect(permissions).toHaveLength(2);
    expect(permissions.map((permission) => permission.resourceName)).toContain('legacy-model');
  });

  it('finds only the requested resource IDs in a batch', async () => {
    const resourceId = objectId();
    const otherResourceId = objectId();
    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: otherResourceId,
        permission: ReadPermissionVal
      }
    ]);

    const permissions = await resourcePermissionRepo.findByResourceIds({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(resourceId)]
    });

    expect(permissions).toHaveLength(1);
    expect(String(permissions[0].resourceId)).toBe(String(resourceId));
  });

  it('finds only affected collaborators and projects the required ACL fields', async () => {
    const resourceId = objectId();
    const otherResourceId = objectId();
    const affectedTmbId = objectId();
    const unaffectedTmbId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        tmbId: affectedTmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        tmbId: unaffectedTmbId,
        permission: WritePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: otherResourceId,
        tmbId: affectedTmbId,
        permission: ManagePermissionVal
      }
    ]);

    const permissions = await resourcePermissionRepo.findByResourceIdsAndCollaborators({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(resourceId)],
      collaborators: [{ tmbId: String(affectedTmbId) }]
    });

    expect(permissions).toHaveLength(1);
    expect(String(permissions[0].resourceId)).toBe(String(resourceId));
    expect(String(permissions[0].tmbId)).toBe(String(affectedTmbId));
    expect(permissions[0]).toMatchObject({ permission: ReadPermissionVal });
    expect(permissions[0]).not.toHaveProperty('teamId');
  });

  it('patches only the requested ACL rows with insert, update, and delete actions', async () => {
    const resourceId = objectId();
    const tmbId = objectId();
    const groupId = objectId();
    const orgId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        tmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        groupId,
        permission: ManagePermissionVal
      }
    ]);

    await resourcePermissionRepo.patchResources({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      patches: [
        {
          resourceId: String(resourceId),
          collaborator: { tmbId: String(tmbId) },
          action: 'update',
          permission: WritePermissionVal
        },
        {
          resourceId: String(resourceId),
          collaborator: { groupId: String(groupId) },
          action: 'delete'
        },
        {
          resourceId: String(resourceId),
          collaborator: { orgId: String(orgId) },
          action: 'insert',
          permission: ReadPermissionVal
        }
      ]
    });

    const rows = await resourcePermissionRepo.findByResourceIds({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(resourceId)]
    });

    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ permission: WritePermissionVal }),
        expect.objectContaining({ permission: ReadPermissionVal })
      ])
    );
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => String(row.groupId) === String(groupId))).toBe(false);
  });
});

describe('resourcePermissionRepo.findResourceKeysByCollaboratorsPermission', () => {
  const teamId = objectId();
  const tmbId = objectId();
  const groupId = objectId();
  const orgId = objectId();

  beforeEach(async () => {
    await MongoResourcePermission.deleteMany({});
  });

  it('matches merged group and org permissions with or and and logic', async () => {
    const resourceWithReadAndWrite = objectId();
    const resourceWithReadOnly = objectId();
    const resourceWithChatLogRole = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        groupId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithReadAndWrite,
        permission: ReadPermissionVal
      },
      {
        teamId,
        orgId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithReadAndWrite,
        permission: WritePermissionVal
      },
      {
        teamId,
        groupId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithReadOnly,
        permission: ReadPermissionVal
      },
      {
        teamId,
        tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithChatLogRole,
        permission: AppReadChatLogRoleVal
      }
    ]);

    const commonOptions = {
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      tmbId: String(tmbId),
      groupIds: [String(groupId)],
      orgIds: [String(orgId)],
      personalPermissionPriority: false
    };

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...commonOptions,
        permission: ReadPermissionVal | WritePermissionVal,
        matchLogic: 'or'
      })
    ).resolves.toEqual(
      expect.arrayContaining([
        String(resourceWithReadAndWrite),
        String(resourceWithReadOnly),
        String(resourceWithChatLogRole)
      ])
    );

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...commonOptions,
        permission: ReadPermissionVal | WritePermissionVal,
        matchLogic: 'and'
      })
    ).resolves.toEqual([String(resourceWithReadAndWrite)]);
  });

  it('lets personal permission override group and org permissions only when requested', async () => {
    const resourceWithPersonalRead = objectId();
    const resourceWithPersonalNone = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithPersonalRead,
        permission: ReadPermissionVal
      },
      {
        teamId,
        orgId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithPersonalRead,
        permission: WritePermissionVal
      },
      {
        teamId,
        tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithPersonalNone,
        permission: 0
      },
      {
        teamId,
        orgId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: resourceWithPersonalNone,
        permission: ReadPermissionVal
      }
    ]);

    const baseOptions = {
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      tmbId: String(tmbId),
      groupIds: [String(groupId)],
      orgIds: [String(orgId)],
      permission: WritePermissionVal,
      matchLogic: 'or' as const
    };

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...baseOptions,
        personalPermissionPriority: true
      })
    ).resolves.toEqual([]);

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...baseOptions,
        personalPermissionPriority: false
      })
    ).resolves.toEqual([String(resourceWithPersonalRead)]);

    const readOptions = {
      ...baseOptions,
      permission: ReadPermissionVal
    } as const;

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...readOptions,
        personalPermissionPriority: true
      })
    ).resolves.toEqual([String(resourceWithPersonalRead)]);

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        ...readOptions,
        personalPermissionPriority: false
      })
    ).resolves.toEqual(
      expect.arrayContaining([String(resourceWithPersonalRead), String(resourceWithPersonalNone)])
    );
  });

  it('uses resourceId for model permissions', async () => {
    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        tmbId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: 'model-with-manage',
        permission: ManagePermissionVal
      },
      {
        teamId,
        groupId,
        resourceType: PerResourceTypeEnum.model,
        resourceId: 'model-with-read',
        permission: ReadPermissionVal
      }
    ]);

    const modelIds = await resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.model,
      tmbId: String(tmbId),
      groupIds: [String(groupId)],
      orgIds: [],
      permission: ReadPermissionVal,
      matchLogic: 'or',
      personalPermissionPriority: true
    });

    expect(modelIds.toSorted()).toEqual(['model-with-manage', 'model-with-read']);
  });

  it('rejects owner and invalid permission queries before reading Mongo', async () => {
    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(tmbId),
        groupIds: [],
        orgIds: [],
        permission: OwnerPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('Owner permission');

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(tmbId),
        groupIds: [],
        orgIds: [],
        permission: 0,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('Permission mask');

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.team,
        tmbId: String(tmbId),
        groupIds: [],
        orgIds: [],
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('does not support resource list queries');
  });
});

describe('resourcePermissionRepo mutation helpers', () => {
  const teamId = objectId();

  beforeEach(async () => {
    await MongoResourcePermission.deleteMany({});
  });

  it('replaces team and model ACLs through the repository', async () => {
    const oldTmbId = objectId();
    const newTmbId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.team,
        resourceId: null,
        tmbId: oldTmbId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.team,
        tmbId: newTmbId,
        permission: ReadPermissionVal
      }
    ]);

    await resourcePermissionRepo.replaceTeam({
      teamId: String(teamId),
      collaborators: [{ tmbId: String(newTmbId), permission: WritePermissionVal }]
    });

    const teamRows = await resourcePermissionRepo.findByResource({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.team
    });
    expect(teamRows).toHaveLength(1);
    expect(String(teamRows[0].tmbId)).toBe(String(newTmbId));
    expect(teamRows[0].permission).toBe(WritePermissionVal);

    await resourcePermissionRepo.replaceResourceByName({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.model,
      resourceName: 'model-a',
      collaborators: [{ tmbId: String(newTmbId), permission: ReadPermissionVal }]
    });

    const modelRows = await resourcePermissionRepo.findByResourceName({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.model,
      resourceName: 'model-a'
    });
    expect(modelRows).toHaveLength(1);
    expect(String(modelRows[0].tmbId)).toBe(String(newTmbId));
    expect(modelRows[0].permission).toBe(ReadPermissionVal);
  });

  it('transfers member permissions and merges duplicate resources', async () => {
    const oldTmbId = objectId();
    const newTmbId = objectId();
    const resourceId = objectId();
    const otherResourceId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        tmbId: oldTmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        tmbId: newTmbId,
        permission: WritePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: otherResourceId,
        tmbId: oldTmbId,
        permission: ManagePermissionVal
      }
    ]);

    await resourcePermissionRepo.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(oldTmbId),
      newTmbId: String(newTmbId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(resourceId), String(otherResourceId)]
    });

    const rows = await resourcePermissionRepo.findByResourceIds({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(resourceId), String(otherResourceId)]
    });

    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ permission: ReadPermissionVal | WritePermissionVal }),
        expect.objectContaining({ permission: ManagePermissionVal })
      ])
    );
    expect(rows.every((row) => String(row.tmbId) === String(newTmbId))).toBe(true);
  });

  it('merges OwnerRoleVal without 32-bit sign overflow and skips NullRoleVal deny rows on transfer', async () => {
    const [oldTmbId, newTmbId, oldOwnerAppId, newOwnerAppId, deniedAppId] = [
      objectId(),
      objectId(),
      objectId(),
      objectId(),
      objectId()
    ];
    const appRow = (resourceId: unknown, tmbId: unknown, permission: number) => ({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId,
      tmbId,
      permission
    });

    await MongoResourcePermission.collection.insertMany([
      appRow(oldOwnerAppId, oldTmbId, OwnerRoleVal),
      appRow(oldOwnerAppId, newTmbId, ReadPermissionVal),
      appRow(newOwnerAppId, oldTmbId, WritePermissionVal),
      appRow(newOwnerAppId, newTmbId, OwnerRoleVal),
      appRow(deniedAppId, oldTmbId, NullRoleVal)
    ]);

    await resourcePermissionRepo.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(oldTmbId),
      newTmbId: String(newTmbId),
      resourceType: PerResourceTypeEnum.app
    });

    const rows = await MongoResourcePermission.find({ teamId }).lean();
    expect(rows).toHaveLength(2);
    expect(
      rows.map((r) => ({
        resourceId: String(r.resourceId),
        tmbId: String(r.tmbId),
        permission: r.permission
      }))
    ).toEqual(
      expect.arrayContaining([
        { resourceId: String(oldOwnerAppId), tmbId: String(newTmbId), permission: OwnerRoleVal },
        { resourceId: String(newOwnerAppId), tmbId: String(newTmbId), permission: OwnerRoleVal }
      ])
    );

    // 同一成员转移为无操作，保持原记录不变。
    await resourcePermissionRepo.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(newTmbId),
      newTmbId: String(newTmbId),
      resourceType: PerResourceTypeEnum.app
    });
    expect(await MongoResourcePermission.countDocuments({ teamId, tmbId: newTmbId })).toBe(2);
  });

  it('preserves inherited group/org permissions without downgrade and normalizes uppercase member IDs on transfer', async () => {
    const [oldTmbId, newTmbId, groupId, orgId, managedAppId, partialAppId, unknownBitAppId] = [
      objectId(),
      objectId(),
      objectId(),
      objectId(),
      objectId(),
      objectId(),
      objectId()
    ];
    const customStoredBit = 0x400;
    const acl = (resourceId: unknown, target: Record<string, unknown>, permission: number) => ({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId,
      ...target,
      permission
    });

    await MongoResourcePermission.collection.insertMany([
      // 组继承 ManageRoleVal 已覆盖 ReadRoleVal -> 不写入个人行。
      acl(managedAppId, { groupId }, ManagePermissionVal),
      acl(managedAppId, { tmbId: oldTmbId }, ReadPermissionVal),
      // 组织写 + 源管理 -> 合并并集写入。
      acl(partialAppId, { orgId }, WritePermissionVal),
      acl(partialAppId, { tmbId: oldTmbId }, ManagePermissionVal),
      // 源含未知存储位 -> 写回保留未知位。
      acl(unknownBitAppId, { groupId }, ManagePermissionVal),
      acl(unknownBitAppId, { tmbId: oldTmbId }, ReadPermissionVal | customStoredBit)
    ]);

    await resourcePermissionRepo.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(oldTmbId).toUpperCase(),
      newTmbId: String(newTmbId).toUpperCase(),
      resourceType: PerResourceTypeEnum.app,
      newTmbInheritedCollaborators: [{ groupId: String(groupId) }, { orgId: String(orgId) }]
    });

    expect(await MongoResourcePermission.countDocuments({ teamId, tmbId: oldTmbId })).toBe(0);
    const findNew = (resourceId: unknown) =>
      MongoResourcePermission.findOne({
        teamId,
        tmbId: newTmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId
      }).lean();
    expect(await findNew(managedAppId)).toBeNull();
    await expect(findNew(partialAppId)).resolves.toMatchObject({
      permission: ManagePermissionVal | WritePermissionVal
    });
    await expect(findNew(unknownBitAppId)).resolves.toMatchObject({
      permission: ManagePermissionVal | ReadPermissionVal | customStoredBit
    });
  });

  it('paginates collaborator resource IDs with a stable _id cursor across in-place deletions and retained rows', async () => {
    const tmbId = objectId();
    const colIds = Array.from({ length: 5 }, () => objectId());
    await MongoResourcePermission.collection.insertMany(
      colIds.map((resourceId) => ({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId,
        tmbId,
        permission: ReadPermissionVal
      }))
    );

    const visited: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      pages += 1;
      const page = await resourcePermissionRepo.findCollaboratorResourcePage({
        teamId: String(teamId),
        collaborator: { tmbId: String(tmbId) },
        resourceType: PerResourceTypeEnum.collection,
        afterId: cursor,
        limit: 2
      });
      visited.push(...page.items.map((item) => item.resourceId));
      // 每批保留第一条并就地删除第二条：稳定 _id 游标既不重扫也不漏扫。
      if (page.items[1]) {
        await resourcePermissionRepo.deleteCollaborator({
          teamId: String(teamId),
          collaborator: { tmbId: String(tmbId) },
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: [page.items[1].resourceId]
        });
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    expect(pages).toBe(3);
    expect(visited).toEqual(colIds.map(String));
  });

  it('migrates organization permissions and merges target collisions', async () => {
    const oldOrgId = objectId();
    const newOrgId = objectId();
    const removedOrgId = objectId();
    const resourceId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        orgId: oldOrgId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId,
        orgId: newOrgId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: objectId(),
        orgId: removedOrgId,
        permission: ReadPermissionVal
      }
    ]);

    await resourcePermissionRepo.migrateOrgPermissions({
      teamId: String(teamId),
      orgIdMap: new Map([
        [String(oldOrgId), String(newOrgId)],
        [String(removedOrgId), undefined]
      ])
    });

    const rows = await MongoResourcePermission.find({ teamId }).lean();
    expect(rows).toHaveLength(1);
    expect(String(rows[0].orgId)).toBe(String(newOrgId));
    expect(rows[0].permission).toBe(ReadPermissionVal | ManagePermissionVal);
  });

  it('replaces multiple resource snapshots in batches', async () => {
    const firstResourceId = objectId();
    const secondResourceId = objectId();
    const staleCollaboratorId = objectId();
    const activeCollaborators = Array.from({ length: 1001 }, (_, index) => ({
      tmbId: String(objectId()),
      permission: index === 0 ? WritePermissionVal : ReadPermissionVal
    }));

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: firstResourceId,
        tmbId: staleCollaboratorId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: secondResourceId,
        tmbId: staleCollaboratorId,
        permission: ManagePermissionVal
      }
    ]);

    await resourcePermissionRepo.replaceResources({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resources: [
        {
          resourceId: String(firstResourceId),
          collaborators: activeCollaborators
        },
        {
          resourceId: String(secondResourceId),
          collaborators: []
        }
      ]
    });

    const rows = await resourcePermissionRepo.findByResourceIds({
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.app,
      resourceIds: [String(firstResourceId), String(secondResourceId)]
    });
    expect(rows).toHaveLength(1001);
    const activeRow = rows.find((row) => String(row.tmbId) === activeCollaborators[0].tmbId);
    expect(activeRow).toMatchObject({ permission: WritePermissionVal });
    expect(String(activeRow?.resourceId)).toBe(String(firstResourceId));
  });

  it('supports resource-specific role maps when querying readable resources', async () => {
    const resourceId = objectId();
    const tmbId = objectId();

    await MongoResourcePermission.create({
      teamId,
      tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId,
      permission: AppReadChatLogRoleVal
    });

    await expect(
      resourcePermissionRepo.findResourceKeysByCollaboratorsPermission({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(tmbId),
        groupIds: [],
        orgIds: [],
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: true,
        rolePerMap: AppRolePerMap
      })
    ).resolves.toEqual([String(resourceId)]);
  });
});

describe('resourcePermissionRepo.insertResources', () => {
  it('空列表或空协作者快照不发起删除、插入', async () => {
    const inserts = vi.spyOn(MongoResourcePermission, 'insertMany');
    const deletes = vi.spyOn(MongoResourcePermission, 'deleteMany');
    try {
      const props = { teamId: String(objectId()), resourceType: PerResourceTypeEnum.collection };
      await resourcePermissionRepo.insertResources({ ...props, resources: [] });
      await resourcePermissionRepo.insertResources({
        ...props,
        resources: [{ resourceId: String(objectId()), collaborators: [] }]
      });
      expect(inserts).not.toHaveBeenCalled();
      expect(deletes).not.toHaveBeenCalled();
    } finally {
      inserts.mockRestore();
      deletes.mockRestore();
    }
  });

  it('新快照直接批量插入，保留其他资源 ACL，重复输入按最后一份快照归一', async () => {
    const teamId = String(objectId());
    const existingId = String(objectId());
    const newId = String(objectId());
    const oldOwner = String(objectId());
    const newOwner = String(objectId());
    await MongoResourcePermission.create({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: existingId,
      tmbId: oldOwner,
      permission: OwnerPermissionVal
    });
    const inserts = vi.spyOn(MongoResourcePermission, 'insertMany');
    const deletes = vi.spyOn(MongoResourcePermission, 'deleteMany');
    try {
      await resourcePermissionRepo.insertResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resources: [
          {
            resourceId: newId,
            collaborators: [{ tmbId: oldOwner, permission: ReadPermissionVal }]
          },
          {
            resourceId: newId,
            collaborators: [{ tmbId: newOwner, permission: OwnerPermissionVal }]
          }
        ]
      });
      expect(inserts).toHaveBeenCalledTimes(1);
      expect(deletes).not.toHaveBeenCalled();
      expect(
        await resourcePermissionRepo.findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: existingId
        })
      ).toEqual([expect.objectContaining({ tmbId: oldOwner, permission: OwnerPermissionVal })]);
      expect(
        await resourcePermissionRepo.findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: newId
        })
      ).toEqual([expect.objectContaining({ tmbId: newOwner, permission: OwnerPermissionVal })]);
    } finally {
      inserts.mockRestore();
      deletes.mockRestore();
    }
  });
});

describe('resourcePermissionRepo collection permission helpers and session guards', () => {
  const readableRoleMask = ReadRoleVal | WriteRoleVal | ManageRoleVal;

  it('queries candidate rows and distinct readable IDs by bitmask with team isolation', async () => {
    const teamId = objectId();
    const otherTeamId = objectId();
    const tmbId = objectId();
    const groupId = objectId();
    const orgId = objectId();
    const ownerColId = objectId();
    const groupColId = objectId();
    const orgColId = objectId();
    const deniedColId = objectId();
    const otherTeamColId = objectId();

    await MongoResourcePermission.collection.insertMany([
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: ownerColId,
        tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: groupColId,
        groupId,
        permission: ReadRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: orgColId,
        orgId,
        permission: WriteRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: deniedColId,
        tmbId,
        permission: NullRoleVal
      },
      {
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: otherTeamColId,
        tmbId,
        permission: ReadRoleVal
      }
    ]);

    const query = {
      teamId: String(teamId),
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: [
        String(ownerColId),
        String(groupColId),
        String(groupColId),
        String(orgColId),
        String(deniedColId),
        String(otherTeamColId)
      ],
      tmbId: String(tmbId),
      groupIds: [String(groupId), String(groupId)],
      orgIds: [String(orgId)],
      permissionMask: readableRoleMask
    };

    const rows = await resourcePermissionRepo.findByResourceIdsWithAnyPermissionBits(query);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => String(row.resourceId)))).toEqual(
      new Set([String(ownerColId), String(groupColId), String(orgColId)])
    );

    const distinctIds =
      await resourcePermissionRepo.findDistinctResourceIdsWithAnyPermissionBits(query);
    expect(new Set(distinctIds)).toEqual(
      new Set([String(ownerColId), String(groupColId), String(orgColId)])
    );

    await expect(
      resourcePermissionRepo.findByResourceIdsWithAnyPermissionBits({
        ...query,
        resourceIds: []
      })
    ).resolves.toEqual([]);
    await expect(
      resourcePermissionRepo.findDistinctResourceIdsWithAnyPermissionBits({
        ...query,
        resourceIds: []
      })
    ).resolves.toEqual([]);
    await expect(
      resourcePermissionRepo.findByResourceIdsWithAnyPermissionBits({
        ...query,
        permissionMask: 0
      })
    ).rejects.toThrow('Permission mask');
    await expect(
      resourcePermissionRepo.findDistinctResourceIdsWithAnyPermissionBits({
        ...query,
        permissionMask: -1
      })
    ).rejects.toThrow('Permission mask');
  });

  it('upserts resource collaborators in batches across chunk boundaries and deletes scoped resources', async () => {
    const teamId = String(objectId());
    const otherTeamId = String(objectId());
    const ownerId = String(objectId());
    const existingColId = String(objectId());
    const otherTeamColId = String(objectId());
    const batchColIds = Array.from({ length: 1001 }, () => String(objectId()));

    await MongoResourcePermission.create([
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: existingColId,
        tmbId: ownerId,
        permission: ReadRoleVal
      },
      {
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: otherTeamColId,
        tmbId: ownerId,
        permission: OwnerRoleVal
      }
    ]);

    await runInTransaction(
      async (tx) => {
        await resourcePermissionRepo.upsertResourceCollaborators({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          entries: [
            {
              resourceId: existingColId,
              collaborator: { tmbId: ownerId },
              permission: OwnerRoleVal
            },
            ...batchColIds.map((resourceId) => ({
              resourceId,
              collaborator: { tmbId: ownerId },
              permission: OwnerRoleVal
            }))
          ],
          tx
        });
      },
      { dialect: 'mongo' }
    );

    await expect(
      MongoResourcePermission.findOne({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: existingColId,
        tmbId: ownerId
      }).lean()
    ).resolves.toMatchObject({ permission: OwnerRoleVal });
    expect(
      await MongoResourcePermission.countDocuments({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: { $in: batchColIds }
      })
    ).toBe(1001);

    await expect(
      Reflect.apply(resourcePermissionRepo.upsertResourceCollaborators, undefined, [
        {
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          entries: [
            {
              resourceId: existingColId,
              collaborator: {},
              permission: OwnerRoleVal
            }
          ]
        }
      ])
    ).rejects.toThrow('requires exactly one collaborator identifier');

    await expect(
      resourcePermissionRepo.deleteByResources({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceIds: []
      })
    ).resolves.toEqual({ acknowledged: true, deletedCount: 0 });

    const deleted = await resourcePermissionRepo.deleteByResources({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: [existingColId, otherTeamColId]
    });
    expect(deleted.deletedCount).toBe(1);
    expect(
      await MongoResourcePermission.countDocuments({
        teamId: otherTeamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: otherTeamColId
      })
    ).toBe(1);
  });

  it('validates session and tx consistency before early returns and reads/writes across all dual-session methods', async () => {
    const teamId = String(objectId());
    const resourceId = String(objectId());
    const oldTmbId = String(objectId());
    const newTmbId = String(objectId());
    await MongoResourcePermission.create({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId,
      tmbId: oldTmbId,
      permission: ReadRoleVal
    });

    const otherSession = await connectionMongo.startSession();
    const oceanbaseTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });

    type SessionOpts = { session?: typeof otherSession; tx?: typeof oceanbaseTx.session };
    const dualSessionCases: Array<{
      name: string;
      mode: 'noop' | 'normal';
      supportsClientSession: boolean;
      invoke: (opts: SessionOpts) => Promise<unknown>;
    }> = [
      {
        name: 'findByResource',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.findByResource({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId,
            ...opts
          })
      },
      {
        name: 'findByResourceIdsAndCollaborators',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.findByResourceIdsAndCollaborators({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [],
            collaborators: [],
            ...opts
          })
      },
      {
        name: 'findByResourceIdsAndCollaborators',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.findByResourceIdsAndCollaborators({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            collaborators: [{ tmbId: oldTmbId }],
            ...opts
          })
      },
      {
        name: 'grantCollaboratorOnResources',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.grantCollaboratorOnResources({
            teamId,
            resourceTypes: [PerResourceTypeEnum.collection],
            resourceIds: [],
            collaborator: { tmbId: newTmbId },
            permission: WriteRoleVal,
            ...opts
          })
      },
      {
        name: 'grantCollaboratorOnResources',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.grantCollaboratorOnResources({
            teamId,
            resourceTypes: [PerResourceTypeEnum.collection],
            resourceIds: [resourceId],
            collaborator: { tmbId: newTmbId },
            permission: WriteRoleVal,
            ...opts
          })
      },
      {
        name: 'upsertResourceCollaborators',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.upsertResourceCollaborators({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            entries: [],
            ...opts
          })
      },
      {
        name: 'upsertResourceCollaborators',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.upsertResourceCollaborators({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            entries: [
              {
                resourceId,
                collaborator: { tmbId: newTmbId },
                permission: WriteRoleVal
              }
            ],
            ...opts
          })
      },
      {
        name: 'deleteByResources',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.deleteByResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [],
            ...opts
          })
      },
      {
        name: 'deleteByResources',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.deleteByResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            ...opts
          })
      },
      {
        name: 'deleteByResourceIdsForTeams',
        mode: 'noop',
        supportsClientSession: false,
        invoke: ({ tx }) =>
          resourcePermissionRepo.deleteByResourceIdsForTeams({
            teamIds: [teamId],
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [],
            tx
          })
      },
      {
        name: 'deleteByResourceIdsForTeams',
        mode: 'normal',
        supportsClientSession: false,
        invoke: ({ tx }) =>
          resourcePermissionRepo.deleteByResourceIdsForTeams({
            teamIds: [teamId],
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            tx
          })
      },
      {
        name: 'findCollaboratorResourcePage',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.findCollaboratorResourcePage({
            teamId,
            collaborator: { tmbId: oldTmbId },
            resourceType: PerResourceTypeEnum.collection,
            limit: 10,
            ...opts
          })
      },
      {
        name: 'deleteCollaborator',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.deleteCollaborator({
            teamId,
            collaborator: { tmbId: oldTmbId },
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [],
            ...opts
          })
      },
      {
        name: 'deleteCollaborator',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.deleteCollaborator({
            teamId,
            collaborator: { tmbId: oldTmbId },
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            ...opts
          })
      },
      {
        name: 'replaceResource',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.replaceResource({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId,
            collaborators: [],
            ...opts
          })
      },
      {
        name: 'replaceResource',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.replaceResource({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resourceId,
            collaborators: [{ tmbId: newTmbId, permission: WriteRoleVal }],
            ...opts
          })
      },
      {
        name: 'replaceResources',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.replaceResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resources: [],
            ...opts
          })
      },
      {
        name: 'replaceResources',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.replaceResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            resources: [
              { resourceId, collaborators: [{ tmbId: newTmbId, permission: WriteRoleVal }] }
            ],
            ...opts
          })
      },
      {
        name: 'patchResources',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            patches: [],
            ...opts
          })
      },
      {
        name: 'patchResources',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.patchResources({
            teamId,
            resourceType: PerResourceTypeEnum.collection,
            patches: [
              {
                resourceId,
                collaborator: { tmbId: oldTmbId },
                action: 'delete'
              }
            ],
            ...opts
          })
      },
      {
        name: 'transferTmbPermissions',
        mode: 'noop',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.transferTmbPermissions({
            teamId,
            oldTmbId,
            newTmbId: oldTmbId,
            resourceType: PerResourceTypeEnum.collection,
            ...opts
          })
      },
      {
        name: 'transferTmbPermissions',
        mode: 'normal',
        supportsClientSession: true,
        invoke: (opts) =>
          resourcePermissionRepo.transferTmbPermissions({
            teamId,
            oldTmbId,
            newTmbId,
            resourceType: PerResourceTypeEnum.collection,
            ...opts
          })
      }
    ];

    try {
      await runInTransaction(
        async (tx) => {
          for (const testCase of dualSessionCases) {
            if (testCase.supportsClientSession) {
              await expect(
                testCase.invoke({ session: otherSession, tx }),
                `${testCase.name} (${testCase.mode}) should reject mismatched session/tx`
              ).rejects.toBeInstanceOf(DbConfigurationError);
            }
            await expect(
              testCase.invoke({ tx: oceanbaseTx.session }),
              `${testCase.name} (${testCase.mode}) should reject non-mongo tx`
            ).rejects.toBeInstanceOf(DbConfigurationError);
          }
        },
        { dialect: 'mongo' }
      );

      // 所有拒绝调用均发生在读写前，原始行保持不变
      const unchangedRows = await MongoResourcePermission.find({ teamId }).lean();
      expect(unchangedRows).toHaveLength(1);
      expect(String(unchangedRows[0].tmbId)).toBe(oldTmbId);
      expect(unchangedRows[0].permission).toBe(ReadRoleVal);

      // 一致的 (session, tx) 组合在 4 个新收口入口均正常读写
      await runInTransaction(
        async (tx) => {
          const matchedSession = bridgeDbSessionToClientSession(tx, 'main');
          expect(matchedSession).toBeDefined();

          await resourcePermissionRepo.grantCollaboratorOnResources({
            teamId,
            resourceTypes: [PerResourceTypeEnum.collection],
            resourceIds: [resourceId],
            collaborator: { tmbId: newTmbId },
            permission: WriteRoleVal,
            session: matchedSession,
            tx
          });

          const page = await resourcePermissionRepo.findCollaboratorResourcePage({
            teamId,
            collaborator: { tmbId: newTmbId },
            resourceType: PerResourceTypeEnum.collection,
            limit: 10,
            session: matchedSession,
            tx
          });
          expect(page.items.map((item) => item.resourceId)).toEqual([resourceId]);

          await resourcePermissionRepo.transferTmbPermissions({
            teamId,
            oldTmbId,
            newTmbId,
            resourceType: PerResourceTypeEnum.collection,
            session: matchedSession,
            tx
          });

          const deleted = await resourcePermissionRepo.deleteCollaborator({
            teamId,
            collaborator: { tmbId: newTmbId },
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            session: matchedSession,
            tx
          });
          expect(deleted.deletedCount).toBe(1);
        },
        { dialect: 'mongo' }
      );

      expect(await MongoResourcePermission.countDocuments({ teamId })).toBe(0);
    } finally {
      oceanbaseTx.dispose('aborted');
      await otherSession.endSession();
    }
  });
});
