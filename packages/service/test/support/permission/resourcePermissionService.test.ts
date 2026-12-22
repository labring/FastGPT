import { defineRepoToken, injectRepo } from '@fastgpt/dal/db/container';
import { DbBoundedDeleteBudgetError, DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely, createOceanBaseTestHarness } from '@fastgpt/dal/db/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { appResourceTreePermissionAdapter } from '@fastgpt/service/core/app/service';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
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
import {
  MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
  MemberModelsCacheDeleteBudgetError
} from '@fastgpt/service/support/permission/model/cache';
import { getTmpDataCollection } from '@test/utils/tmpDataFixture';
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
  listResourcePage: vi.fn().mockResolvedValue({ items: [] }),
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
  findDistinctTeamIdsByCollaborator: vi.fn().mockResolvedValue([]),
  deleteCollaborator: vi.fn().mockResolvedValue(0),
  deleteByResource: vi.fn().mockResolvedValue(0),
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

  it('invalidates member model auth cache only when writes affect model permissions', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const resourceId = createEntityId();
    const invalidateMemberModelsCache = vi.fn().mockResolvedValue(undefined);
    const deleteCollaborator = vi.fn().mockResolvedValue(1);
    const findDistinctTeamIdsByCollaborator = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([teamId, otherTeamId]);
    const upsertResourceCollaborators = vi.fn().mockResolvedValue(undefined);
    const service = new ResourcePermissionService({
      resourcePermissionRepo: createStubRepo({
        deleteCollaborator,
        findDistinctTeamIdsByCollaborator,
        upsertResourceCollaborators
      }),
      invalidateMemberModelsCache
    });
    const managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      await service.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.app,
        tx: managedTx.session
      });
      await service.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        excludeResourceType: PerResourceTypeEnum.model,
        tx: managedTx.session
      });
      await service.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: [],
        excludeResourceType: PerResourceTypeEnum.app,
        tx: managedTx.session
      });
      // 省略 teamId 且无模型 ACL 受影响时，不应触发任何团队缓存失效
      await service.deleteCollaboratorPermissions({
        collaborator: { tmbId },
        tx: managedTx.session
      });
      await service.grantCollaboratorOnResources({
        teamId,
        resourceTypes: [PerResourceTypeEnum.dataset],
        resourceIds: [resourceId],
        collaborator: { tmbId },
        permission: ReadRoleVal,
        tx: managedTx.session
      });
      expect(invalidateMemberModelsCache).not.toHaveBeenCalled();

      await service.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model,
        tx: managedTx.session
      });
      // 同时传入 resourceType 与 excludeResourceType 时，与仓储一致按包含优先触发失效
      await service.deleteCollaboratorPermissions({
        teamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model,
        excludeResourceType: PerResourceTypeEnum.model,
        tx: managedTx.session
      });
      // 省略 teamId 时按受影响的模型 ACL 团队逐一失效
      await service.deleteCollaboratorPermissions({
        collaborator: { tmbId },
        tx: managedTx.session
      });
      await service.grantCollaboratorOnResources({
        teamId,
        resourceTypes: [PerResourceTypeEnum.model],
        resourceIds: [resourceId],
        collaborator: { tmbId },
        permission: ReadRoleVal,
        tx: managedTx.session
      });

      expect(invalidateMemberModelsCache).toHaveBeenCalledTimes(5);
      expect(invalidateMemberModelsCache).toHaveBeenNthCalledWith(1, {
        teamId,
        tx: managedTx.session
      });
      expect(invalidateMemberModelsCache).toHaveBeenNthCalledWith(2, {
        teamId,
        tx: managedTx.session
      });
      expect(invalidateMemberModelsCache).toHaveBeenNthCalledWith(3, {
        teamId,
        tx: managedTx.session,
        maxRows: MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS
      });
      expect(invalidateMemberModelsCache).toHaveBeenNthCalledWith(4, {
        teamId: otherTeamId,
        tx: managedTx.session,
        maxRows: MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS
      });
      expect(invalidateMemberModelsCache).toHaveBeenNthCalledWith(5, {
        teamId,
        tx: managedTx.session
      });
    } finally {
      managedTx.dispose('aborted');
    }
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

  it('declares TmpDataRepoToken only in model-touching self-started transactions', async () => {
    const localTeamId = createEntityId();
    const tmbId = createEntityId();
    const modelId = createEntityId();
    const appId = createEntityId();
    const txSpy = vi.spyOn(dalTransaction, 'runInTransaction');

    try {
      await resourcePermissionService.grantCollaboratorOnResources({
        teamId: localTeamId,
        resourceTypes: [PerResourceTypeEnum.model],
        resourceIds: [modelId],
        collaborator: { tmbId },
        permission: ReadRoleVal
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        TmpDataRepoToken
      ]);

      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId: localTeamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.model,
        resourceIds: [modelId]
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        TmpDataRepoToken
      ]);

      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId: localTeamId,
        collaborator: { tmbId }
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        TmpDataRepoToken
      ]);

      await resourcePermissionService.migrateOrgPermissions({
        teamId: localTeamId,
        orgIdMap: new Map()
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        TmpDataRepoToken
      ]);

      await resourcePermissionService.grantCollaboratorOnResources({
        teamId: localTeamId,
        resourceTypes: [PerResourceTypeEnum.app],
        resourceIds: [appId],
        collaborator: { tmbId },
        permission: ReadRoleVal
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([ResourcePermissionRepoToken]);

      await resourcePermissionService.deleteCollaboratorPermissions({
        teamId: localTeamId,
        collaborator: { tmbId },
        resourceType: PerResourceTypeEnum.app,
        resourceIds: [appId]
      });
      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([ResourcePermissionRepoToken]);
    } finally {
      txSpy.mockRestore();
      await clearResourcePermissionCollection();
    }
  });

  it('commits app permission writes and inherit_permission update in one OceanBase transaction and rolls them back together on failure', async () => {
    const localTeamId = createEntityId();
    const parentId = createEntityId();
    const resourceId = createEntityId();
    const ownerTmbId = createEntityId();
    const childTmbId = createEntityId();

    const parentPermRow = {
      _id: createEntityId(),
      team_id: localTeamId,
      resource_type: PerResourceTypeEnum.app,
      resource_id: Buffer.from(parentId, 'utf8'),
      resource_id_is_null: 0,
      resource_name: Buffer.alloc(0),
      collaborator_type: 'tmb',
      collaborator_id: ownerTmbId,
      permission: WriteRoleVal
    };
    const childPermRow = {
      _id: createEntityId(),
      team_id: localTeamId,
      resource_type: PerResourceTypeEnum.app,
      resource_id: Buffer.from(resourceId, 'utf8'),
      resource_id_is_null: 0,
      resource_name: Buffer.alloc(0),
      collaborator_type: 'tmb',
      collaborator_id: childTmbId,
      permission: ReadRoleVal
    };

    // 1. 混合模式路由与单事务原子性校验（无外部 SeekDB 时也稳定验证 AppRepoToken + ResourcePermissionRepoToken 同事务路径）。
    let failOnAppUpdate = false;
    const txEvents: Array<{
      queries: Array<{ sql: string }>;
      committed: boolean;
      rolledBack: boolean;
    }> = [];
    const mockOb = createMockOceanBaseKysely((query) => {
      const lowerSql = query.sql.trim().toLowerCase();
      txEvents.at(-1)?.queries.push({ sql: lowerSql });
      if (lowerSql.startsWith('select') && lowerSql.includes('`resource_permissions`')) {
        const stringParams = query.parameters.map((param) =>
          Buffer.isBuffer(param) ? param.toString('utf8') : String(param)
        );
        if (stringParams.includes(parentId)) {
          return { rows: [parentPermRow] };
        }
        if (stringParams.includes(resourceId)) {
          return { rows: [childPermRow] };
        }
        return { rows: [] };
      }
      if (lowerSql.startsWith('select') && lowerSql.includes('`apps`')) {
        return { rows: [] };
      }
      if (
        (lowerSql.startsWith('delete') || lowerSql.startsWith('insert')) &&
        lowerSql.includes('`resource_permissions`')
      ) {
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      if (lowerSql.startsWith('update') && lowerSql.includes('`apps`')) {
        if (failOnAppUpdate) {
          throw new Error('simulated app inherit_permission update failure');
        }
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      throw new Error(`Unexpected OceanBase query in app resume inheritance test: ${query.sql}`);
    });
    const txRunnerSpy = vi.fn(async ({ execute }) => {
      const event = { queries: [] as Array<{ sql: string }>, committed: false, rolledBack: false };
      txEvents.push(event);
      try {
        const result = await execute(mockOb.db);
        event.committed = true;
        return result;
      } catch (error) {
        event.rolledBack = true;
        throw error;
      }
    });
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');
    const txSpy = vi.spyOn(dalTransaction, 'runInTransaction');
    const service = new ResourcePermissionService();

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_resume_app_test',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: txRunnerSpy,
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });

      await service.resumeResourcePermissionInheritance({
        resource: {
          _id: resourceId,
          teamId: localTeamId,
          parentId,
          type: 'folder'
        },
        resourceType: PerResourceTypeEnum.app,
        resourceTreeAdapter: appResourceTreePermissionAdapter
      });

      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(txSpy.mock.calls[0]?.[1]?.repos).toEqual([ResourcePermissionRepoToken, AppRepoToken]);
      expect(txRunnerSpy).toHaveBeenCalledTimes(1);
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      expect(txEvents).toHaveLength(1);
      expect(txEvents[0]?.committed).toBe(true);
      expect(txEvents[0]?.rolledBack).toBe(false);
      expect(
        txEvents[0]?.queries.some(
          (q) =>
            (q.sql.startsWith('insert') || q.sql.startsWith('delete')) &&
            q.sql.includes('`resource_permissions`')
        )
      ).toBe(true);
      expect(
        txEvents[0]?.queries.some(
          (q) =>
            q.sql.startsWith('update') &&
            q.sql.includes('`apps`') &&
            q.sql.includes('`inherit_permission`')
        )
      ).toBe(true);

      failOnAppUpdate = true;
      await expect(
        service.resumeResourcePermissionInheritance({
          resource: {
            _id: resourceId,
            teamId: localTeamId,
            parentId,
            type: 'folder'
          },
          resourceType: PerResourceTypeEnum.app,
          resourceTreeAdapter: appResourceTreePermissionAdapter
        })
      ).rejects.toThrow('simulated app inherit_permission update failure');

      expect(txSpy).toHaveBeenCalledTimes(2);
      expect(txSpy.mock.calls[1]?.[1]?.repos).toEqual([ResourcePermissionRepoToken, AppRepoToken]);
      expect(txRunnerSpy).toHaveBeenCalledTimes(2);
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      expect(txEvents).toHaveLength(2);
      expect(txEvents[1]?.committed).toBe(false);
      expect(txEvents[1]?.rolledBack).toBe(true);
      expect(
        txEvents[1]?.queries.some(
          (q) =>
            (q.sql.startsWith('insert') || q.sql.startsWith('delete')) &&
            q.sql.includes('`resource_permissions`')
        )
      ).toBe(true);
      expect(
        txEvents[1]?.queries.some(
          (q) =>
            q.sql.startsWith('update') &&
            q.sql.includes('`apps`') &&
            q.sql.includes('`inherit_permission`')
        )
      ).toBe(true);
    } finally {
      mongoStartSessionSpy.mockRestore();
      txSpy.mockRestore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    // 2. 真实 SeekDB / OceanBase：验证权限表写入与 apps.inherit_permission 更新同事务提交及故障一并回滚。
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1'
        );
      }
      return;
    }

    const requiredTables = [
      'apps',
      'app_ancestors',
      'app_model_issues',
      'resource_permissions'
    ] as const;
    const requiredTableSet = new Set<string>(requiredTables);
    const requiredDdls = coreOceanBaseDdls.filter((ddl) =>
      extractOceanBaseCreateTableNames(ddl).some((name) => requiredTableSet.has(name))
    );
    const obHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...requiredTables],
      ddls: requiredDdls
    });
    const realTxSpy = vi.spyOn(dalTransaction, 'runInTransaction');

    try {
      const dbRow = await obHarness.db
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const parsedUrl = new URL(obUri);
      parsedUrl.pathname = `/${dbRow.db}`;

      await closeDbRuntime();
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: parsedUrl.toString(),
        requireLegacyMongo: true
      });

      const appRepo = injectRepo(AppRepoToken);
      const rpRepo = injectRepo(ResourcePermissionRepoToken);
      const parentApp = await appRepo.create({
        data: {
          teamId: localTeamId,
          tmbId: ownerTmbId,
          name: 'Parent Folder',
          type: AppTypeEnum.folder,
          inheritPermission: true
        }
      });
      const childApp = await appRepo.create({
        data: {
          teamId: localTeamId,
          tmbId: childTmbId,
          parentId: parentApp._id,
          name: 'Child Folder',
          type: AppTypeEnum.folder,
          inheritPermission: false
        }
      });

      await runInTransaction(
        async (tx) => {
          await rpRepo.replaceResource({
            teamId: localTeamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: parentApp._id,
            collaborators: [{ tmbId: ownerTmbId, permission: WriteRoleVal }],
            tx
          });
          await rpRepo.replaceResource({
            teamId: localTeamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: childApp._id,
            collaborators: [{ tmbId: childTmbId, permission: ReadRoleVal }],
            tx
          });
        },
        { repos: [ResourcePermissionRepoToken] }
      );

      await expect(
        service.resumeResourcePermissionInheritance({
          resource: {
            _id: childApp._id,
            teamId: localTeamId,
            parentId: parentApp._id,
            type: 'folder'
          },
          resourceType: PerResourceTypeEnum.app,
          resourceTreeAdapter: {
            ...appResourceTreePermissionAdapter,
            setInheritPermission: async (args) => {
              await appResourceTreePermissionAdapter.setInheritPermission(args);
              throw new Error('simulated post-update rollback');
            }
          }
        })
      ).rejects.toThrow('simulated post-update rollback');

      expect(realTxSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        AppRepoToken
      ]);
      expect((await appRepo.findById({ id: childApp._id }))?.inheritPermission).toBe(false);
      const rolledBackPerms = await rpRepo.findByResource({
        teamId: localTeamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: childApp._id
      });
      expect(rolledBackPerms.map((item) => item.tmbId)).toEqual([childTmbId]);

      await service.resumeResourcePermissionInheritance({
        resource: {
          _id: childApp._id,
          teamId: localTeamId,
          parentId: parentApp._id,
          type: 'folder'
        },
        resourceType: PerResourceTypeEnum.app,
        resourceTreeAdapter: appResourceTreePermissionAdapter
      });

      expect(realTxSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        AppRepoToken
      ]);
      expect((await appRepo.findById({ id: childApp._id }))?.inheritPermission).toBe(true);
      const committedPerms = await rpRepo.findByResource({
        teamId: localTeamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: childApp._id
      });
      expect(committedPerms.map((item) => item.tmbId).sort()).toEqual(
        [ownerTmbId, childTmbId].sort()
      );
    } finally {
      realTxSpy.mockRestore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
      await obHarness.close();
    }
  }, 60_000);

  it('rejects resumeResourcePermissionInheritance before touching OceanBase in hybrid mode when adapter repo is Mongo-only', async () => {
    const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });
    const localTeamId = createEntityId();
    const resourceId = createEntityId();
    const replaceResource = vi.fn().mockResolvedValue(undefined);
    const mockOb = createMockOceanBaseKysely((query) => {
      throw new Error(`Unexpected OceanBase query before hybrid rejection: ${query.sql}`);
    });
    const txRunnerSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    const service = new ResourcePermissionService({
      resourcePermissionRepo: createStubRepo({ replaceResource })
    });
    const txSpy = vi.spyOn(dalTransaction, 'runInTransaction');

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_resume_test',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: txRunnerSpy,
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });

      // app 与 dataset 域均已适配 OceanBase，此处使用专用 Mongo-only 测试仓储验证混合模式前置拒绝。
      await expect(
        service.resumeResourcePermissionInheritance({
          resource: {
            _id: resourceId,
            teamId: localTeamId,
            type: 'folder'
          },
          resourceType: PerResourceTypeEnum.dataset,
          resourceTreeAdapter: {
            ...appResourceTreePermissionAdapter,
            txRepos: [mongoOnlyTestRepoToken]
          }
        })
      ).rejects.toThrow(DbConfigurationError);

      expect(txSpy.mock.calls.at(-1)?.[1]?.repos).toEqual([
        ResourcePermissionRepoToken,
        mongoOnlyTestRepoToken
      ]);

      expect(txRunnerSpy).not.toHaveBeenCalled();
      expect(mockOb.queries).toHaveLength(0);
      expect(replaceResource).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }
  });

  it('shares cumulative cache delete budget across multiple teams in deleteCollaboratorPermissions (rollback with outer tx, auto-recover without outer tx)', async () => {
    const teamIds = [createEntityId(), createEntityId(), createEntityId()];
    const controlTeamId = createEntityId();
    const groupId = createEntityId();
    const modelId = createEntityId();
    const expireAt = new Date(Date.now() + 600_000);
    const cacheCounts = [600, 600, 5] as const;

    const tmpDataCol = getTmpDataCollection();
    const countTeamCache = (tid: string) =>
      tmpDataCol.countDocuments({ dataId: new RegExp(`^my_models--${tid}--`) });

    await clearResourcePermissionCollection();
    await tmpDataCol.deleteMany({ dataId: /^my_models--/ });
    try {
      await insertResourcePermissionDocs([
        ...teamIds.map((tid) => ({
          teamId: tid,
          resourceType: PerResourceTypeEnum.model,
          resourceId: modelId,
          groupId,
          permission: ReadRoleVal
        })),
        {
          teamId: controlTeamId,
          resourceType: PerResourceTypeEnum.model,
          resourceId: modelId,
          groupId: createEntityId(),
          permission: ReadRoleVal
        }
      ]);

      await tmpDataCol.insertMany([
        ...teamIds.flatMap((tid, teamIdx) =>
          Array.from({ length: cacheCounts[teamIdx] }, (_, i) => ({
            dataId: `my_models--${tid}--m-${i}`,
            data: { teamId: tid, tmbId: `m-${i}`, modelIds: [modelId] },
            expireAt
          }))
        ),
        ...Array.from({ length: 2 }, (_, i) => ({
          dataId: `my_models--${controlTeamId}--m-${i}`,
          data: { teamId: controlTeamId, tmbId: `m-${i}`, modelIds: [modelId] },
          expireAt
        }))
      ]);

      // 1. 外传 tx 时，累计删除 600 + 600 + 5 > 1,000，整笔事务回滚三队 ACL 与全部 1,205 条缓存。
      await expect(
        runInTransaction(
          (tx) =>
            resourcePermissionService.deleteCollaboratorPermissions({
              collaborator: { groupId },
              tx
            }),
          { repos: [ResourcePermissionRepoToken, TmpDataRepoToken] }
        )
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof MemberModelsCacheDeleteBudgetError &&
          error instanceof DbBoundedDeleteBudgetError &&
          error.teamIds.length === 3 &&
          teamIds.every((tid) => error.teamIds.includes(tid))
      );

      for (const [idx, tid] of teamIds.entries()) {
        expect(await countTeamCache(tid)).toBe(cacheCounts[idx]);
      }
      expect(await countTeamCache(controlTeamId)).toBe(2);
      expect(
        await countResourcePermissionDocs({
          resourceType: PerResourceTypeEnum.model,
          groupId
        })
      ).toBe(3);

      // 2. 不传外层 tx 时，由自身事务恢复路径分批清理全部三队缓存并原子完成删除，对照团队完好。
      expect(MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS).toBe(1_000);
      expect(
        await resourcePermissionService.deleteCollaboratorPermissions({
          collaborator: { groupId }
        })
      ).toBe(3);
      for (const tid of teamIds) {
        expect(await countTeamCache(tid)).toBe(0);
      }
      expect(await countTeamCache(controlTeamId)).toBe(2);
      expect(
        await countResourcePermissionDocs({
          resourceType: PerResourceTypeEnum.model,
          groupId
        })
      ).toBe(0);
    } finally {
      await clearResourcePermissionCollection();
      await tmpDataCol.deleteMany({ dataId: /^my_models--/ });
    }
  });
});
