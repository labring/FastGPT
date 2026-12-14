import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AppReadChatLogRoleVal,
  AppRolePerMap
} from '@fastgpt/global/support/permission/app/constant';
import {
  ManagePermissionVal,
  NullRoleVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  ReadRoleVal,
  WritePermissionVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { Types } from '@fastgpt/service/common/mongo';
import {
  ResourcePermissionService,
  resourcePermissionService
} from '@fastgpt/service/support/permission/resourcePermissionService';
import {
  clearResourcePermissionCollection,
  countResourcePermissionDocs,
  findOneResourcePermissionDoc,
  findResourcePermissionDocs,
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const objectId = () => new Types.ObjectId();

const createStubRepo = (
  overrides: Partial<ResourcePermissionRepository> = {}
): ResourcePermissionRepository => ({
  findByResource: vi.fn().mockResolvedValue([]),
  findByTeam: vi.fn().mockResolvedValue([]),
  findByResourceIds: vi.fn().mockResolvedValue([]),
  findByResourceIdsAndCollaborators: vi.fn().mockResolvedValue([]),
  findByCollaborators: vi.fn().mockResolvedValue([]),
  findPermission: vi.fn().mockResolvedValue(null),
  findDistinctResourceIdsByCollaborators: vi.fn().mockResolvedValue([]),
  findByResourceIdsWithAnyPermissionBits: vi.fn().mockResolvedValue([]),
  findDistinctResourceIdsWithAnyPermissionBits: vi.fn().mockResolvedValue([]),
  findCollaboratorResourcePage: vi.fn().mockResolvedValue({ items: [] }),
  listByTeamAndTmbs: vi.fn().mockResolvedValue([]),
  listOrgRowsByTeam: vi.fn().mockResolvedValue([]),
  upsertCollaborator: vi.fn().mockResolvedValue(undefined),
  upsertResourceCollaborators: vi.fn().mockResolvedValue(undefined),
  insertResources: vi.fn().mockResolvedValue(0),
  replaceResource: vi.fn().mockResolvedValue(undefined),
  replaceResources: vi.fn().mockResolvedValue(undefined),
  replaceTeam: vi.fn().mockResolvedValue(undefined),
  patchResources: vi.fn().mockResolvedValue(undefined),
  applyRowMutations: vi.fn().mockResolvedValue(undefined),
  deleteCollaborator: vi.fn().mockResolvedValue(0),
  deleteByResource: vi.fn().mockResolvedValue(0),
  deleteByResourceName: vi.fn().mockResolvedValue(0),
  deleteByResources: vi.fn().mockResolvedValue(0),
  deleteByResourceIdsForTeams: vi.fn().mockResolvedValue(0),
  deleteByResourceIdsAcrossTeams: vi.fn().mockResolvedValue(0),
  deleteByTeam: vi.fn().mockResolvedValue(0),
  ...overrides
});

describe('ResourcePermissionService L0 unit tests (constructor DI fake repo)', () => {
  it('validates permission queries before touching the repository', async () => {
    const findDistinct = vi.fn().mockResolvedValue([]);
    const service = new ResourcePermissionService({
      resourcePermissionRepo: createStubRepo({
        findDistinctResourceIdsByCollaborators: findDistinct
      })
    });
    const teamId = createEntityId();
    const tmbId = createEntityId();

    await expect(
      service.findResourceKeysByCollaboratorsPermission({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        tmbId,
        groupIds: [],
        orgIds: [],
        permission: OwnerPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('Owner permission');

    await expect(
      service.findResourceKeysByCollaboratorsPermission({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        tmbId,
        groupIds: [],
        orgIds: [],
        permission: 0,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('Permission mask');

    await expect(
      service.findResourceKeysByCollaboratorsPermission({
        teamId,
        resourceType: PerResourceTypeEnum.team,
        tmbId,
        groupIds: [],
        orgIds: [],
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: false
      })
    ).rejects.toThrow('does not support resource list queries');

    expect(findDistinct).not.toHaveBeenCalled();
  });

  it('merges personal priority and multi-bit AND intersection purely through repository queries', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const groupId = createEntityId();
    const resPersonal = createEntityId();
    const resPersonalDeny = createEntityId();
    const resInherited = createEntityId();

    const findDistinct = vi.fn(
      async (
        params: Parameters<
          ResourcePermissionRepository['findDistinctResourceIdsByCollaborators']
        >[0]
      ) => {
        if (params.tmbId && params.roleMask === undefined) {
          return [resPersonal, resPersonalDeny];
        }
        if (params.tmbId && params.roleMask !== undefined) {
          return [resPersonal];
        }
        return [resPersonalDeny, resInherited];
      }
    );

    const service = new ResourcePermissionService({
      resourcePermissionRepo: createStubRepo({
        findDistinctResourceIdsByCollaborators: findDistinct
      })
    });

    const keys = await service.findResourceKeysByCollaboratorsPermission({
      teamId,
      resourceType: PerResourceTypeEnum.dataset,
      tmbId,
      groupIds: [groupId],
      orgIds: [],
      permission: ReadPermissionVal,
      matchLogic: 'or',
      personalPermissionPriority: true
    });

    expect(keys.toSorted()).toEqual([resPersonal, resInherited].toSorted());
  });
});

describe('ResourcePermissionService.findResourceKeysByCollaboratorsPermission (Mongo integration)', () => {
  const teamId = objectId();
  const tmbId = objectId();
  const groupId = objectId();
  const orgId = objectId();

  beforeEach(async () => {
    await clearResourcePermissionCollection();
  });

  it('matches merged group and org permissions with or and and logic', async () => {
    const resourceWithReadAndWrite = objectId();
    const resourceWithReadOnly = objectId();
    const resourceWithChatLogRole = objectId();

    await insertResourcePermissionDocs([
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
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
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
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        ...commonOptions,
        permission: ReadPermissionVal | WritePermissionVal,
        matchLogic: 'and'
      })
    ).resolves.toEqual([String(resourceWithReadAndWrite)]);
  });

  it('lets personal permission override group and org permissions only when requested', async () => {
    const resourceWithPersonalRead = objectId();
    const resourceWithPersonalNone = objectId();

    await insertResourcePermissionDocs([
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
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        ...baseOptions,
        personalPermissionPriority: true
      })
    ).resolves.toEqual([]);

    await expect(
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        ...baseOptions,
        personalPermissionPriority: false
      })
    ).resolves.toEqual([String(resourceWithPersonalRead)]);

    const readOptions = {
      ...baseOptions,
      permission: ReadPermissionVal
    } as const;

    await expect(
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        ...readOptions,
        personalPermissionPriority: true
      })
    ).resolves.toEqual([String(resourceWithPersonalRead)]);

    await expect(
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        ...readOptions,
        personalPermissionPriority: false
      })
    ).resolves.toEqual(
      expect.arrayContaining([String(resourceWithPersonalRead), String(resourceWithPersonalNone)])
    );
  });

  it('uses resourceId for model permissions and supports custom rolePerMap', async () => {
    const appResourceId = objectId();

    await insertResourcePermissionDocs([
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
      },
      {
        teamId,
        tmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appResourceId,
        permission: AppReadChatLogRoleVal
      }
    ]);

    const modelIds = await resourcePermissionService.findResourceKeysByCollaboratorsPermission({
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

    await expect(
      resourcePermissionService.findResourceKeysByCollaboratorsPermission({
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
    ).resolves.toEqual([String(appResourceId)]);
  });
});

describe('ResourcePermissionService transfer, org migration, and dual-session guards', () => {
  const teamId = objectId();

  beforeEach(async () => {
    await clearResourcePermissionCollection();
  });

  it('transfers member permissions, merges duplicate resources, preserves OwnerRoleVal & skips NullRoleVal', async () => {
    const [oldTmbId, newTmbId, mergedAppId, soleAppId, oldOwnerAppId, newOwnerAppId, deniedAppId] =
      [objectId(), objectId(), objectId(), objectId(), objectId(), objectId(), objectId()];

    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: mergedAppId,
        tmbId: oldTmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: mergedAppId,
        tmbId: newTmbId,
        permission: WritePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: soleAppId,
        tmbId: oldTmbId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: oldOwnerAppId,
        tmbId: oldTmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: oldOwnerAppId,
        tmbId: newTmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: newOwnerAppId,
        tmbId: oldTmbId,
        permission: WritePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: newOwnerAppId,
        tmbId: newTmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: deniedAppId,
        tmbId: oldTmbId,
        permission: NullRoleVal
      }
    ]);

    await resourcePermissionService.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(oldTmbId),
      newTmbId: String(newTmbId),
      resourceType: PerResourceTypeEnum.app
    });

    const rows = await findResourcePermissionDocs({ teamId });
    expect(rows).toHaveLength(4);
    expect(
      rows.map((r) => ({
        resourceId: String(r.resourceId),
        tmbId: String(r.tmbId),
        permission: r.permission
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          resourceId: String(mergedAppId),
          tmbId: String(newTmbId),
          permission: ReadPermissionVal | WritePermissionVal
        },
        { resourceId: String(soleAppId), tmbId: String(newTmbId), permission: ManagePermissionVal },
        { resourceId: String(oldOwnerAppId), tmbId: String(newTmbId), permission: OwnerRoleVal },
        { resourceId: String(newOwnerAppId), tmbId: String(newTmbId), permission: OwnerRoleVal }
      ])
    );

    // 同一成员转移为无操作
    await resourcePermissionService.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(newTmbId),
      newTmbId: String(newTmbId),
      resourceType: PerResourceTypeEnum.app
    });
    expect(await countResourcePermissionDocs({ teamId, tmbId: newTmbId })).toBe(4);
  });

  it('preserves inherited group/org permissions without downgrade and normalizes uppercase IDs on transfer', async () => {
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

    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: managedAppId,
        groupId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: managedAppId,
        tmbId: oldTmbId,
        permission: ReadPermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: partialAppId,
        orgId,
        permission: WritePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: partialAppId,
        tmbId: oldTmbId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: unknownBitAppId,
        groupId,
        permission: ManagePermissionVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: unknownBitAppId,
        tmbId: oldTmbId,
        permission: ReadPermissionVal | customStoredBit
      }
    ]);

    await resourcePermissionService.transferTmbPermissions({
      teamId: String(teamId),
      oldTmbId: String(oldTmbId).toUpperCase(),
      newTmbId: String(newTmbId).toUpperCase(),
      resourceType: PerResourceTypeEnum.app,
      newTmbInheritedCollaborators: [{ groupId: String(groupId) }, { orgId: String(orgId) }]
    });

    expect(await countResourcePermissionDocs({ teamId, tmbId: oldTmbId })).toBe(0);
    const findNew = (resourceId: Types.ObjectId) =>
      findOneResourcePermissionDoc({
        teamId,
        tmbId: newTmbId,
        resourceType: PerResourceTypeEnum.app,
        resourceId
      });

    expect(await findNew(managedAppId)).toBeNull();
    await expect(findNew(partialAppId)).resolves.toMatchObject({
      permission: ManagePermissionVal | WritePermissionVal
    });
    await expect(findNew(unknownBitAppId)).resolves.toMatchObject({
      permission: ManagePermissionVal | ReadPermissionVal | customStoredBit
    });
  });

  it('migrates organization permissions and merges target collisions', async () => {
    const oldOrgId = objectId();
    const newOrgId = objectId();
    const removedOrgId = objectId();
    const resourceId = objectId();

    await insertResourcePermissionDocs([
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

    await resourcePermissionService.migrateOrgPermissions({
      teamId: String(teamId),
      orgIdMap: new Map([
        [String(oldOrgId), String(newOrgId)],
        [String(removedOrgId), undefined]
      ])
    });

    const rows = await findResourcePermissionDocs({ teamId });
    expect(rows).toHaveLength(1);
    expect(String(rows[0].orgId)).toBe(String(newOrgId));
    expect(rows[0].permission).toBe(ReadPermissionVal | ManagePermissionVal);
  });

  it('validates tx dialect consistency before early returns and executes consistently with DbSession', async () => {
    const localTeamId = String(objectId());
    const resourceId = String(objectId());
    const oldTmbId = String(objectId());
    const newTmbId = String(objectId());

    await insertResourcePermissionDoc({
      teamId: localTeamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId,
      tmbId: oldTmbId,
      permission: ReadRoleVal
    });

    const oceanbaseTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });
    const logDatasourceTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: null
    });

    try {
      await runInTransaction(
        async (_tx) => {
          const txCalls = [
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.grantCollaboratorOnResources({
                teamId: localTeamId,
                resourceTypes: [PerResourceTypeEnum.collection],
                resourceIds: [],
                collaborator: { tmbId: newTmbId },
                permission: WriteRoleVal,
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.deleteCollaboratorPermissions({
                teamId: localTeamId,
                collaborator: { tmbId: oldTmbId },
                resourceType: PerResourceTypeEnum.collection,
                resourceIds: [],
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.transferTmbPermissions({
                teamId: localTeamId,
                oldTmbId,
                newTmbId: oldTmbId,
                resourceType: PerResourceTypeEnum.collection,
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.replaceTeamCollaborators({
                teamId: localTeamId,
                collaborators: [],
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.updateTeamCollaborator({
                teamId: localTeamId,
                collaborator: { tmbId: newTmbId },
                permission: WriteRoleVal,
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.migrateOrgPermissions({
                teamId: localTeamId,
                orgIdMap: new Map(),
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.createResourcePermissions({
                resource: {
                  _id: resourceId,
                  teamId: localTeamId,
                  type: 'folder'
                },
                resourceType: PerResourceTypeEnum.collection,
                tmbId: oldTmbId,
                ...opts
              }),
            (opts: { tx?: typeof oceanbaseTx.session }) =>
              resourcePermissionService.resumeResourcePermissionInheritance({
                resource: {
                  _id: resourceId,
                  teamId: localTeamId,
                  type: 'folder'
                },
                resourceTreeAdapter: {
                  findDirectChildren: async () => [],
                  setInheritPermission: async () => undefined
                },
                resourceType: PerResourceTypeEnum.app,
                ...opts
              })
          ];

          for (const invoke of txCalls) {
            await expect(invoke({ tx: oceanbaseTx.session })).rejects.toBeInstanceOf(
              DbConfigurationError
            );
            await expect(invoke({ tx: logDatasourceTx.session })).rejects.toBeInstanceOf(
              DbConfigurationError
            );
          }
        },
        { repos: [ResourcePermissionRepoToken] }
      );

      // 拒绝调用均发生在读写前，原始行保持不变
      const unchangedRows = await findResourcePermissionDocs({ teamId: localTeamId });
      expect(unchangedRows).toHaveLength(1);
      expect(String(unchangedRows[0].tmbId)).toBe(oldTmbId);

      // 有效的 Mongo tx 正常读写
      await runInTransaction(
        async (tx) => {
          await resourcePermissionService.grantCollaboratorOnResources({
            teamId: localTeamId,
            resourceTypes: [PerResourceTypeEnum.collection],
            resourceIds: [resourceId],
            collaborator: { tmbId: newTmbId },
            permission: WriteRoleVal,
            tx
          });

          const page = await injectRepo(ResourcePermissionRepoToken).findCollaboratorResourcePage({
            teamId: localTeamId,
            collaborator: { tmbId: newTmbId },
            resourceType: PerResourceTypeEnum.collection,
            limit: 10,
            tx
          });
          expect(page.items.map((item) => item.resourceId)).toEqual([resourceId]);

          await resourcePermissionService.transferTmbPermissions({
            teamId: localTeamId,
            oldTmbId,
            newTmbId,
            resourceType: PerResourceTypeEnum.collection,
            tx
          });

          await resourcePermissionService.deleteCollaboratorPermissions({
            teamId: localTeamId,
            collaborator: { tmbId: newTmbId },
            resourceType: PerResourceTypeEnum.collection,
            resourceIds: [resourceId],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      );

      expect(await countResourcePermissionDocs({ teamId: localTeamId })).toBe(0);
    } finally {
      await oceanbaseTx.dispose('aborted');
      await logDatasourceTx.dispose('aborted');
    }
  });
});
