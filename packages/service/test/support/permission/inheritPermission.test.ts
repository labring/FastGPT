import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ManageRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { appResourceTreePermissionAdapter } from '@fastgpt/service/core/app/service';
import { findAppDocs, getAppCollection } from '@test/utils/appFixture';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import {
  resumeInheritPermission,
  syncCollaborators
} from '@fastgpt/service/support/permission/inheritPermission';
import {
  ResourcePermissionService,
  resourcePermissionService,
  runWithResourcePermissionTx,
  type ResourceTreePermissionAdapter,
  type WritableResourceTreePermissionAdapter
} from '@fastgpt/service/support/permission/resourcePermissionService';
import { getFakeUsers } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { describe, expect, it, vi } from 'vitest';

const createPartialRepoStub = (
  overrides: Partial<ResourcePermissionRepository>
): ResourcePermissionRepository =>
  new Proxy(injectRepo(ResourcePermissionRepoToken), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) {
        return Reflect.get(overrides, prop);
      }
      return Reflect.get(target, prop, receiver);
    }
  });

const toPermissionMap = (collaborators: { tmbId?: string; permission: number }[]) =>
  new Map(collaborators.map((collaborator) => [collaborator.tmbId, collaborator.permission]));

describe.sequential('resource permission inheritance', () => {
  it.each([true, false])(
    'scopes collection descendants to one dataset (root carries dataset=%s)',
    async (hasDataset) => {
      let calls = 0;
      const findDirectChildren = vi.fn(
        async (_params: { teamId: string; datasetId?: string; parentIds: string[] }) =>
          calls++ === 0 ? [{ _id: 'child', parentId: 'root', inheritPermission: true }] : []
      );
      const findCollectionDatasetId = vi.fn().mockResolvedValue('dataset-id');
      const findByResourceIdsAndCollaborators = vi.fn().mockResolvedValue([]);
      const patchResources = vi.fn().mockResolvedValue(undefined);
      const service = new ResourcePermissionService({
        resourcePermissionRepo: createPartialRepoStub({
          findByResourceIdsAndCollaborators,
          patchResources
        })
      });
      const managedTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        await service.syncResourceTreePermissions({
          resource: {
            _id: 'root',
            teamId: 'team-id',
            type: 'folder',
            ...(hasDataset ? { datasetId: 'dataset-id' } : {})
          },
          resourceTreeAdapter: {
            findDirectChildren,
            findCollectionDatasetId
          },
          resourceType: PerResourceTypeEnum.collection,
          oldParentCollaborators: [],
          newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
          tx: managedTx.session
        });
        expect(
          findDirectChildren.mock.calls.map(([params]) => ({
            teamId: params.teamId,
            datasetId: params.datasetId,
            parentIds: params.parentIds
          }))
        ).toEqual([
          { teamId: 'team-id', datasetId: 'dataset-id', parentIds: ['root'] },
          { teamId: 'team-id', datasetId: 'dataset-id', parentIds: ['child'] }
        ]);
        expect(findCollectionDatasetId).toHaveBeenCalledTimes(hasDataset ? 0 : 1);
      } finally {
        managedTx.dispose('aborted');
        vi.restoreAllMocks();
      }
    }
  );

  it('does not traverse the team when the collection root cannot resolve a dataset', async () => {
    const findDirectChildren = vi.fn();
    const findCollectionDatasetId = vi.fn().mockResolvedValue(undefined);
    const managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        resourcePermissionService.syncResourceTreePermissions({
          resource: { _id: 'missing-root', teamId: 'team-id', type: 'folder' },
          resourceTreeAdapter: {
            findDirectChildren,
            findCollectionDatasetId
          },
          resourceType: PerResourceTypeEnum.collection,
          oldParentCollaborators: [],
          newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
          tx: managedTx.session
        })
      ).rejects.toThrow('Collection dataset not found');
      expect(findDirectChildren).not.toHaveBeenCalled();
    } finally {
      managedTx.dispose('aborted');
    }
  });

  const createApp = async ({
    user,
    name,
    type,
    parentId,
    inheritPermission = true
  }: {
    user: parseHeaderCertRet;
    name: string;
    type: AppTypeEnum;
    parentId?: string;
    inheritPermission?: boolean;
  }) =>
    runInTransaction(async (tx) => {
      const app = await injectRepo(AppRepoToken).create({
        data: {
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          ...(parentId ? { parentId } : {}),
          name,
          type,
          inheritPermission
        },
        tx
      });
      await createResourceDefaultCollaborators({
        resource: app,
        resourceType: PerResourceTypeEnum.app,
        tx,
        tmbId: String(user.tmbId)
      });
      return app;
    });

  it('materializes complete ACLs for folders and ordinary resources', async () => {
    const users = await getFakeUsers(3);
    const folder = await createApp({
      user: users.owner,
      name: 'folder',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'child',
      type: AppTypeEnum.simple,
      parentId: String(folder._id)
    });

    const parentCollaborators = [
      { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal },
      { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
    ];

    await runInTransaction(async (tx) => {
      await resourcePermissionService.updateResourceCollaborators({
        resource: folder,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(folder._id),
          resourceType: PerResourceTypeEnum.app,
          tx
        }),
        newCollaborators: parentCollaborators,
        tx
      });
    });

    const childCollaborators = await getResourceOwnedClbs({
      teamId: String(users.owner.teamId),
      resourceId: String(child._id),
      resourceType: PerResourceTypeEnum.app
    });
    expect(toPermissionMap(childCollaborators)).toEqual(
      new Map([
        [String(users.owner.tmbId), OwnerRoleVal],
        [String(users.members[0].tmbId), ReadRoleVal]
      ])
    );
  });

  it('batches a single-level tree without per-child writes', async () => {
    const resourceId = 'folder-id';
    const children = Array.from({ length: 5000 }, (_, index) => ({
      _id: `child-${index}`,
      parentId: resourceId,
      teamId: 'team-id',
      type: AppTypeEnum.simple,
      inheritPermission: true
    }));
    let findCalls = 0;
    const findDirectChildren = vi.fn(async () => (++findCalls === 1 ? children : []));
    const findByResourceIdsAndCollaborators = vi.fn().mockResolvedValue([]);
    const patchResources = vi.fn().mockResolvedValue(undefined);
    const service = new ResourcePermissionService({
      resourcePermissionRepo: createPartialRepoStub({
        findByResourceIdsAndCollaborators,
        patchResources
      })
    });

    const managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await service.syncResourceTreePermissions({
        resource: {
          _id: resourceId,
          teamId: 'team-id',
          type: AppTypeEnum.folder
        },
        resourceTreeAdapter: { findDirectChildren },
        resourceType: PerResourceTypeEnum.app,
        oldParentCollaborators: [],
        newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
        tx: managedTx.session
      });
    } finally {
      managedTx.dispose('aborted');
      vi.restoreAllMocks();
    }

    expect(findDirectChildren).toHaveBeenCalledTimes(2);
    expect(findByResourceIdsAndCollaborators).toHaveBeenCalledTimes(1);
    expect(findByResourceIdsAndCollaborators.mock.calls[0][0].collaborators).toEqual([
      { tmbId: 'owner-id' }
    ]);
    expect(patchResources).toHaveBeenCalledTimes(1);
    expect(patchResources.mock.calls[0][0].patches).toHaveLength(5000);
    expect(patchResources.mock.calls[0][0].patches[0]).toMatchObject({
      action: 'insert',
      permission: ManageRoleVal
    });
  });

  it('classifies inherited ACL changes into insert, update, and delete patches', async () => {
    const children = ['update-child', 'delete-child', 'insert-child'].map((resourceId) => ({
      _id: resourceId,
      parentId: 'folder-id',
      teamId: 'team-id',
      type: AppTypeEnum.simple,
      inheritPermission: true
    }));
    let findCalls = 0;
    const findDirectChildren = vi.fn(async () => (++findCalls === 1 ? children : []));
    const findByResourceIdsAndCollaborators = vi.fn().mockResolvedValue([
      { resourceId: 'update-child', tmbId: 'owner-id', permission: ReadRoleVal },
      { resourceId: 'delete-child', tmbId: 'removed-id', permission: ReadRoleVal }
    ]);
    const patchResources = vi.fn().mockResolvedValue(undefined);
    const service = new ResourcePermissionService({
      resourcePermissionRepo: createPartialRepoStub({
        findByResourceIdsAndCollaborators,
        patchResources
      })
    });

    const managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await service.syncResourceTreePermissions({
        resource: {
          _id: 'folder-id',
          teamId: 'team-id',
          type: AppTypeEnum.folder
        },
        resourceTreeAdapter: { findDirectChildren },
        resourceType: PerResourceTypeEnum.app,
        oldParentCollaborators: [
          { tmbId: 'owner-id', permission: ReadRoleVal },
          { tmbId: 'removed-id', permission: ReadRoleVal }
        ],
        newParentCollaborators: [
          { tmbId: 'owner-id', permission: WriteRoleVal },
          { tmbId: 'added-id', permission: ReadRoleVal }
        ],
        tx: managedTx.session
      });
    } finally {
      managedTx.dispose('aborted');
      vi.restoreAllMocks();
    }

    expect(findByResourceIdsAndCollaborators).toHaveBeenCalledTimes(1);
    const patches = patchResources.mock.calls[0][0].patches;
    expect(patches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: 'update-child',
          collaborator: expect.objectContaining({ tmbId: 'owner-id' }),
          action: 'update',
          permission: WriteRoleVal
        }),
        expect.objectContaining({
          resourceId: 'delete-child',
          collaborator: expect.objectContaining({ tmbId: 'removed-id' }),
          action: 'delete'
        }),
        expect.objectContaining({
          resourceId: 'insert-child',
          collaborator: expect.objectContaining({ tmbId: 'added-id' }),
          action: 'insert',
          permission: ReadRoleVal
        })
      ])
    );
  });

  it('inherits existing parent ACLs when creating a child and isolates false branches', async () => {
    const users = await getFakeUsers(3);
    const parent = await createApp({
      user: users.owner,
      name: 'create-parent',
      type: AppTypeEnum.folder
    });
    const parentCollaborators = [
      { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal },
      { tmbId: String(users.members[1].tmbId), permission: ReadRoleVal }
    ];

    await runInTransaction(async (tx) => {
      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          tx
        }),
        newCollaborators: parentCollaborators,
        tx
      });

      const inheritedChild = await injectRepo(AppRepoToken).create({
        data: {
          teamId: String(users.owner.teamId),
          tmbId: String(users.members[0].tmbId),
          parentId: String(parent._id),
          name: 'created-inherited-child',
          type: AppTypeEnum.simple
        },
        tx
      });
      await resourcePermissionService.createResourcePermissions({
        resource: {
          _id: String(inheritedChild._id),
          type: inheritedChild.type,
          teamId: String(inheritedChild.teamId),
          parentId: String(parent._id)
        },
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(users.members[0].tmbId),
        tx
      });

      const isolatedChild = await injectRepo(AppRepoToken).create({
        data: {
          teamId: String(users.owner.teamId),
          tmbId: String(users.members[0].tmbId),
          parentId: String(parent._id),
          name: 'created-isolated-child',
          type: AppTypeEnum.simple,
          inheritPermission: false
        },
        tx
      });
      await resourcePermissionService.createResourcePermissions({
        resource: {
          _id: String(isolatedChild._id),
          type: isolatedChild.type,
          teamId: String(isolatedChild.teamId),
          parentId: String(parent._id),
          inheritPermission: false
        },
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(users.members[0].tmbId),
        tx
      });
    });

    const [inheritedChild, isolatedChild] = await findAppDocs(
      {
        teamId: users.owner.teamId,
        name: { $in: ['created-inherited-child', 'created-isolated-child'] }
      },
      { sort: { name: 1 } }
    );
    const inheritedCollaborators = await getResourceOwnedClbs({
      teamId: String(users.owner.teamId),
      resourceId: String(inheritedChild._id),
      resourceType: PerResourceTypeEnum.app
    });
    const isolatedCollaborators = await getResourceOwnedClbs({
      teamId: String(users.owner.teamId),
      resourceId: String(isolatedChild._id),
      resourceType: PerResourceTypeEnum.app
    });

    expect(toPermissionMap(inheritedCollaborators)).toEqual(
      new Map([
        [String(users.owner.tmbId), ManageRoleVal],
        [String(users.members[1].tmbId), ReadRoleVal],
        [String(users.members[0].tmbId), OwnerRoleVal]
      ])
    );
    expect(toPermissionMap(isolatedCollaborators)).toEqual(
      new Map([[String(users.members[0].tmbId), OwnerRoleVal]])
    );
  });

  it('propagates through multiple levels but stops at independent descendants', async () => {
    const users = await getFakeUsers(2);
    const parent = await createApp({
      user: users.owner,
      name: 'multi-parent',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'multi-child',
      type: AppTypeEnum.folder,
      parentId: String(parent._id)
    });
    const grandchild = await createApp({
      user: users.owner,
      name: 'multi-grandchild',
      type: AppTypeEnum.simple,
      parentId: String(child._id)
    });
    const independent = await createApp({
      user: users.owner,
      name: 'multi-independent',
      type: AppTypeEnum.folder,
      parentId: String(parent._id),
      inheritPermission: false
    });
    const independentChild = await createApp({
      user: users.owner,
      name: 'multi-independent-child',
      type: AppTypeEnum.simple,
      parentId: String(independent._id)
    });

    await runInTransaction(async (tx) => {
      const oldCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(parent._id),
        resourceType: PerResourceTypeEnum.app,
        tx
      });
      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators,
        newCollaborators: [
          ...oldCollaborators,
          { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
        ],
        tx
      });
    });

    const collaboratorsByName = new Map(
      await Promise.all(
        [child, grandchild, independent, independentChild].map(
          async (resource) =>
            [
              resource.name,
              toPermissionMap(
                await getResourceOwnedClbs({
                  teamId: String(users.owner.teamId),
                  resourceId: String(resource._id),
                  resourceType: PerResourceTypeEnum.app
                })
              )
            ] as const
        )
      )
    );
    const inheritedMap = new Map([
      [String(users.owner.tmbId), OwnerRoleVal],
      [String(users.members[0].tmbId), ReadRoleVal]
    ]);
    const isolatedMap = new Map([[String(users.owner.tmbId), OwnerRoleVal]]);

    expect(collaboratorsByName.get('multi-child')).toEqual(inheritedMap);
    expect(collaboratorsByName.get('multi-grandchild')).toEqual(inheritedMap);
    expect(collaboratorsByName.get('multi-independent')).toEqual(isolatedMap);
    expect(collaboratorsByName.get('multi-independent-child')).toEqual(isolatedMap);
  });

  it('removes inherited access while preserving child-only access', async () => {
    const users = await getFakeUsers(4);
    const parent = await createApp({
      user: users.owner,
      name: 'parent',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'child',
      type: AppTypeEnum.simple,
      parentId: String(parent._id)
    });

    const owner = { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal };
    const reader = { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal };
    const extra = { tmbId: String(users.members[1].tmbId), permission: WriteRoleVal };
    const parentBefore = [owner, reader, extra];

    await runInTransaction(async (tx) => {
      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          tx
        }),
        newCollaborators: parentBefore,
        tx
      });

      const childBefore = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(child._id),
        resourceType: PerResourceTypeEnum.app,
        tx
      });
      await runWithResourcePermissionTx({
        tx,
        fn: (tx) =>
          injectRepo(ResourcePermissionRepoToken).replaceResource({
            teamId: String(users.owner.teamId),
            resourceType: PerResourceTypeEnum.app,
            resourceId: String(child._id),
            collaborators: [
              ...childBefore,
              { tmbId: String(users.members[2].tmbId), permission: ManageRoleVal }
            ],
            tx
          })
      });

      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: parentBefore,
        newCollaborators: [owner, extra],
        tx
      });
    });

    const collaborators = await getResourceOwnedClbs({
      teamId: String(users.owner.teamId),
      resourceId: String(child._id),
      resourceType: PerResourceTypeEnum.app
    });
    expect(toPermissionMap(collaborators)).toEqual(
      new Map([
        [String(users.owner.tmbId), OwnerRoleVal],
        [String(users.members[1].tmbId), WriteRoleVal],
        [String(users.members[2].tmbId), ManageRoleVal]
      ])
    );
  });

  it('does not propagate through an independent subtree', async () => {
    const users = await getFakeUsers(2);
    const parent = await createApp({
      user: users.owner,
      name: 'parent',
      type: AppTypeEnum.folder
    });
    const independent = await createApp({
      user: users.owner,
      name: 'independent',
      type: AppTypeEnum.folder,
      parentId: String(parent._id),
      inheritPermission: false
    });

    await runInTransaction(async (tx) => {
      const oldCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(parent._id),
        resourceType: PerResourceTypeEnum.app,
        tx
      });
      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators,
        newCollaborators: [
          ...oldCollaborators,
          { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
        ],
        tx
      });
    });

    const collaborators = await getResourceOwnedClbs({
      teamId: String(users.owner.teamId),
      resourceId: String(independent._id),
      resourceType: PerResourceTypeEnum.app
    });
    expect(toPermissionMap(collaborators)).toEqual(
      new Map([[String(users.owner.tmbId), OwnerRoleVal]])
    );
  });

  it('recalculates a moved resource and resumes inheritance', async () => {
    const users = await getFakeUsers(3);
    const oldParent = await createApp({
      user: users.owner,
      name: 'old-parent',
      type: AppTypeEnum.folder
    });
    const newParent = await createApp({
      user: users.owner,
      name: 'new-parent',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'child',
      type: AppTypeEnum.simple,
      parentId: String(oldParent._id)
    });

    await runInTransaction(async (tx) => {
      const newParentCollaborators = [
        ...(await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(newParent._id),
          resourceType: PerResourceTypeEnum.app,
          tx
        })),
        { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
      ];
      await runWithResourcePermissionTx({
        tx,
        fn: (tx) =>
          injectRepo(ResourcePermissionRepoToken).replaceResource({
            teamId: String(users.owner.teamId),
            resourceType: PerResourceTypeEnum.app,
            resourceId: String(newParent._id),
            collaborators: newParentCollaborators,
            tx
          })
      });

      const moved = await resourcePermissionService.moveResourcePermissions({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: child.parentId,
          inheritPermission: child.inheritPermission
        },
        newParentId: String(newParent._id),
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        newParentCollaborators,
        tx
      });
      expect(toPermissionMap(moved.collaborators)).toEqual(
        expect.objectContaining(toPermissionMap(newParentCollaborators))
      );

      await getAppCollection().updateOne(
        { _id: new Types.ObjectId(child._id) },
        {
          $set: {
            parentId: new Types.ObjectId(String(newParent._id)),
            inheritPermission: false
          }
        },
        { session: bridgeDbSessionToClientSession(tx, 'main') }
      );
      await resourcePermissionService.resumeResourcePermissionInheritance({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: newParent._id,
          inheritPermission: false
        },
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        tx
      });
    });

    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(child._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [String(users.owner.tmbId), OwnerRoleVal],
        [String(users.members[0].tmbId), ReadRoleVal]
      ])
    );
    await expect(
      injectRepo(AppRepoToken).findById({ id: String(child._id) })
    ).resolves.toMatchObject({
      parentId: String(newParent._id),
      inheritPermission: true
    });
  });

  it('moves a resource to root and removes only inherited parent permissions', async () => {
    const users = await getFakeUsers(3);
    const parent = await createApp({
      user: users.owner,
      name: 'root-move-parent',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'root-move-child',
      type: AppTypeEnum.simple,
      parentId: String(parent._id)
    });
    const parentCollaborators = [
      { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal },
      { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
    ];

    await runInTransaction(async (tx) => {
      await resourcePermissionService.updateResourceCollaborators({
        resource: parent,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          tx
        }),
        newCollaborators: parentCollaborators,
        tx
      });

      const childCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(child._id),
        resourceType: PerResourceTypeEnum.app,
        tx
      });
      await runWithResourcePermissionTx({
        tx,
        fn: (tx) =>
          injectRepo(ResourcePermissionRepoToken).replaceResource({
            teamId: String(users.owner.teamId),
            resourceType: PerResourceTypeEnum.app,
            resourceId: String(child._id),
            collaborators: [
              ...childCollaborators,
              { tmbId: String(users.members[1].tmbId), permission: ManageRoleVal }
            ],
            tx
          })
      });

      const moved = await resourcePermissionService.moveResourcePermissions({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: child.parentId,
          inheritPermission: child.inheritPermission
        },
        newParentId: undefined,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.app,
        newParentCollaborators: [],
        tx
      });

      expect(toPermissionMap(moved.collaborators)).toEqual(
        new Map([
          [String(users.owner.tmbId), OwnerRoleVal],
          [String(users.members[1].tmbId), ManageRoleVal]
        ])
      );
      await getAppCollection().updateOne(
        { _id: new Types.ObjectId(child._id) },
        { $set: { parentId: null } },
        { session: bridgeDbSessionToClientSession(tx, 'main') }
      );
    });

    await expect(
      injectRepo(AppRepoToken).findById({ id: String(child._id) })
    ).resolves.toMatchObject({
      parentId: null
    });
    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(child._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [String(users.owner.tmbId), OwnerRoleVal],
        [String(users.members[1].tmbId), ManageRoleVal]
      ])
    );
  });

  const createAppTreeAdapter = (): {
    adapter: WritableResourceTreePermissionAdapter;
    setInheritCalls: Array<{
      teamId: string;
      resourceId: string;
      inheritPermission: boolean;
      hasTx: boolean;
    }>;
  } => {
    const setInheritCalls: Array<{
      teamId: string;
      resourceId: string;
      inheritPermission: boolean;
      hasTx: boolean;
    }> = [];
    const adapter: WritableResourceTreePermissionAdapter = {
      findDirectChildren: appResourceTreePermissionAdapter.findDirectChildren,
      setInheritPermission: async ({ teamId, resourceId, inheritPermission, tx }) => {
        setInheritCalls.push({
          teamId,
          resourceId,
          inheritPermission,
          hasTx: tx !== undefined
        });
        await appResourceTreePermissionAdapter.setInheritPermission({
          teamId,
          resourceId,
          inheritPermission,
          tx
        });
      }
    };
    return { adapter, setInheritCalls };
  };

  it('supports ResourceTreePermissionAdapter + DbSession across update, move, sync and resume', async () => {
    const users = await getFakeUsers(3);
    const teamId = String(users.owner.teamId);
    const ownerId = String(users.owner.tmbId);
    const readerId = String(users.members[0].tmbId);
    const writerId = String(users.members[1].tmbId);

    const parent = await createApp({
      user: users.owner,
      name: 'adapter-parent',
      type: AppTypeEnum.folder
    });
    const childFolder = await createApp({
      user: users.owner,
      name: 'adapter-child-folder',
      type: AppTypeEnum.folder,
      parentId: String(parent._id)
    });
    const grandchild = await createApp({
      user: users.owner,
      name: 'adapter-grandchild',
      type: AppTypeEnum.simple,
      parentId: String(childFolder._id)
    });
    const targetParent = await createApp({
      user: users.owner,
      name: 'adapter-target-parent',
      type: AppTypeEnum.folder
    });

    const { adapter, setInheritCalls } = createAppTreeAdapter();

    // 1. 通过 adapter + DbSession 更新父级协作者并传播到多层继承后代
    const parentCollaborators = [
      { tmbId: ownerId, permission: OwnerRoleVal },
      { tmbId: readerId, permission: ReadRoleVal }
    ];
    await runInTransaction(
      async (tx) => {
        const oldCollaborators = await injectRepo(ResourcePermissionRepoToken).findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(parent._id),
          tx
        });
        await resourcePermissionService.updateResourceCollaborators({
          resource: {
            _id: String(parent._id),
            teamId,
            type: parent.type,
            inheritPermission: true
          },
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          oldCollaborators,
          newCollaborators: parentCollaborators,
          tx
        });
      },
      { dialect: 'mongo' }
    );

    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(grandchild._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [readerId, ReadRoleVal]
      ])
    );

    // 2. 子目录修改父级继承协作者产生冲突：通过 adapter.setInheritPermission 断开继承并保留 tx
    await runInTransaction(
      async (tx) => {
        const oldChildCollaborators = await injectRepo(ResourcePermissionRepoToken).findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(childFolder._id),
          tx
        });
        await resourcePermissionService.updateResourceCollaborators({
          resource: {
            _id: String(childFolder._id),
            teamId,
            type: childFolder.type,
            parentId: String(parent._id),
            inheritPermission: true
          },
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          oldCollaborators: oldChildCollaborators,
          newCollaborators: [{ tmbId: ownerId, permission: OwnerRoleVal }],
          parentCollaborators,
          tx
        });
      },
      { dialect: 'mongo' }
    );

    expect(setInheritCalls).toContainEqual({
      teamId,
      resourceId: String(childFolder._id),
      inheritPermission: false,
      hasTx: true
    });
    await expect(
      injectRepo(AppRepoToken).findById({ id: String(childFolder._id) })
    ).resolves.toMatchObject({
      inheritPermission: false
    });

    // 3. 通过 inheritPermission.resumeInheritPermission + adapter + DbSession 恢复继承并传播子树
    await runInTransaction(
      async (tx) => {
        await resumeInheritPermission({
          resource: {
            _id: String(childFolder._id),
            teamId,
            type: childFolder.type,
            parentId: String(parent._id),
            inheritPermission: false
          },
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          tx
        });
      },
      { dialect: 'mongo' }
    );

    await expect(
      injectRepo(AppRepoToken).findById({ id: String(childFolder._id) })
    ).resolves.toMatchObject({
      inheritPermission: true
    });
    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(grandchild._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [readerId, ReadRoleVal]
      ])
    );

    // 4. 通过 moveResourcePermissions + adapter + DbSession 移动目录并传播目标父级权限
    const targetParentCollaborators = [
      { tmbId: ownerId, permission: OwnerRoleVal },
      { tmbId: writerId, permission: WriteRoleVal }
    ];
    await runInTransaction(
      async (tx) => {
        await injectRepo(ResourcePermissionRepoToken).replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(targetParent._id),
          collaborators: targetParentCollaborators,
          tx
        });
        await resourcePermissionService.moveResourcePermissions({
          resource: {
            _id: String(childFolder._id),
            teamId,
            type: childFolder.type,
            parentId: String(parent._id),
            inheritPermission: true
          },
          newParentId: String(targetParent._id),
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          newParentCollaborators: targetParentCollaborators,
          tx
        });
        await getAppCollection().updateOne(
          { _id: new Types.ObjectId(childFolder._id), teamId: new Types.ObjectId(teamId) },
          { $set: { parentId: new Types.ObjectId(String(targetParent._id)) } },
          { session: bridgeDbSessionToClientSession(tx, 'main') }
        );
      },
      { dialect: 'mongo' }
    );

    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(grandchild._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [writerId, WriteRoleVal]
      ])
    );

    // 5. 通过 syncResourceTreePermissions + adapter + DbSession 同步子资源变更
    await runInTransaction(
      async (tx) => {
        await resourcePermissionService.syncResourceTreePermissions({
          resource: {
            _id: String(childFolder._id),
            teamId,
            type: childFolder.type,
            parentId: String(targetParent._id),
            inheritPermission: true
          },
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          oldParentCollaborators: targetParentCollaborators,
          newParentCollaborators: [
            ...targetParentCollaborators,
            { tmbId: readerId, permission: ReadRoleVal }
          ],
          tx
        });
      },
      { dialect: 'mongo' }
    );

    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(grandchild._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [writerId, WriteRoleVal],
        [readerId, ReadRoleVal]
      ])
    );
  });

  it('rejects invalid adapter/model combinations, missing/mismatched sessions, and preserves transaction rollback', async () => {
    const readOnlyAdapter: ResourceTreePermissionAdapter = {
      findDirectChildren: vi.fn().mockResolvedValue([])
    };
    const resource = {
      _id: '64b7f4c2f1a2b3c4d5e6f7a1',
      teamId: '64b7f4c2f1a2b3c4d5e6f700',
      type: AppTypeEnum.folder
    };

    // 编译期契约验证：4 个多步写入入口均禁止省略 tx
    const assertCompileTimeRequiredTx = (
      writableAdapter: WritableResourceTreePermissionAdapter
    ) => {
      // @ts-expect-error syncResourceTreePermissions requires tx
      void resourcePermissionService.syncResourceTreePermissions({
        resource,
        resourceTreeAdapter: readOnlyAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldParentCollaborators: [],
        newParentCollaborators: []
      });
      // @ts-expect-error updateResourceCollaborators requires tx
      void resourcePermissionService.updateResourceCollaborators({
        resource,
        resourceTreeAdapter: writableAdapter,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: [],
        newCollaborators: []
      });
      // @ts-expect-error moveResourcePermissions requires tx
      void resourcePermissionService.moveResourcePermissions({
        resource,
        resourceTreeAdapter: readOnlyAdapter,
        resourceType: PerResourceTypeEnum.app,
        newParentCollaborators: []
      });
      // @ts-expect-error syncCollaborators requires tx
      void syncCollaborators({
        teamId: resource.teamId,
        resourceId: resource._id,
        resourceType: PerResourceTypeEnum.app,
        collaborators: [],
        oldParentCollaborators: []
      });
    };
    expect(typeof assertCompileTimeRequiredTx).toBe('function');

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
        async (tx: DbSession) => {
          // 缺省 resourceTreeAdapter 或写入口缺 setInheritPermission 时立即拒绝
          await expect(
            Reflect.apply(
              resourcePermissionService.syncResourceTreePermissions,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceType: PerResourceTypeEnum.app,
                  oldParentCollaborators: [],
                  newParentCollaborators: [],
                  tx
                }
              ]
            )
          ).rejects.toThrow('requires resourceTreeAdapter');

          await expect(
            Reflect.apply(
              resourcePermissionService.updateResourceCollaborators,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceTreeAdapter: readOnlyAdapter,
                  resourceType: PerResourceTypeEnum.app,
                  oldCollaborators: [],
                  newCollaborators: [],
                  tx
                }
              ]
            )
          ).rejects.toThrow('setInheritPermission');

          await expect(
            Reflect.apply(
              resourcePermissionService.resumeResourcePermissionInheritance,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceTreeAdapter: readOnlyAdapter,
                  resourceType: PerResourceTypeEnum.app
                }
              ]
            )
          ).rejects.toThrow('setInheritPermission');

          await expect(
            Reflect.apply(resumeInheritPermission, undefined, [
              {
                resource,
                resourceType: PerResourceTypeEnum.app
              }
            ])
          ).rejects.toThrow('requires resourceTreeAdapter');

          // 错配可选事务在 adapter 校验前 fail-closed
          await expect(
            resourcePermissionService.resumeResourcePermissionInheritance({
              resource,
              resourceTreeAdapter: readOnlyAdapter as WritableResourceTreePermissionAdapter,
              resourceType: PerResourceTypeEnum.app,
              tx: logDatasourceTx.session
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);

          // 必填事务方法在缺省 resourceTreeAdapter 时同样先校验 tx，避免先抛 adapter 错误
          await expect(
            Reflect.apply(
              resourcePermissionService.syncResourceTreePermissions,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceType: PerResourceTypeEnum.app,
                  oldParentCollaborators: [],
                  newParentCollaborators: []
                }
              ]
            )
          ).rejects.toThrow('syncResourceTreePermissions requires tx');
          await expect(
            Reflect.apply(
              resourcePermissionService.syncResourceTreePermissions,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceType: PerResourceTypeEnum.app,
                  oldParentCollaborators: [],
                  newParentCollaborators: []
                }
              ]
            )
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            Reflect.apply(
              resourcePermissionService.syncResourceTreePermissions,
              resourcePermissionService,
              [
                {
                  resource,
                  resourceType: PerResourceTypeEnum.app,
                  oldParentCollaborators: [],
                  newParentCollaborators: [],
                  tx: logDatasourceTx.session
                }
              ]
            )
          ).rejects.toBeInstanceOf(DbConfigurationError);

          // 表驱动校验 4 个多步写入入口：缺省 tx、跨方言或错配数据源 tx 均在读写前 fail-closed
          const { adapter: writableAdapter } = createAppTreeAdapter();
          const requiredSessionEntries: Array<{
            name: string;
            invoke: (sessionOpts: Record<string, unknown>) => Promise<unknown>;
          }> = [
            {
              name: 'syncResourceTreePermissions',
              invoke: (sessionOpts) =>
                Reflect.apply(
                  resourcePermissionService.syncResourceTreePermissions,
                  resourcePermissionService,
                  [
                    {
                      resource,
                      resourceTreeAdapter: readOnlyAdapter,
                      resourceType: PerResourceTypeEnum.app,
                      oldParentCollaborators: [],
                      newParentCollaborators: [],
                      ...sessionOpts
                    }
                  ]
                )
            },
            {
              name: 'updateResourceCollaborators',
              invoke: (sessionOpts) =>
                Reflect.apply(
                  resourcePermissionService.updateResourceCollaborators,
                  resourcePermissionService,
                  [
                    {
                      resource,
                      resourceTreeAdapter: writableAdapter,
                      resourceType: PerResourceTypeEnum.app,
                      oldCollaborators: [],
                      newCollaborators: [],
                      ...sessionOpts
                    }
                  ]
                )
            },
            {
              name: 'moveResourcePermissions',
              invoke: (sessionOpts) =>
                Reflect.apply(
                  resourcePermissionService.moveResourcePermissions,
                  resourcePermissionService,
                  [
                    {
                      resource,
                      resourceTreeAdapter: readOnlyAdapter,
                      resourceType: PerResourceTypeEnum.app,
                      newParentCollaborators: [],
                      ...sessionOpts
                    }
                  ]
                )
            },
            {
              name: 'syncCollaborators',
              invoke: (sessionOpts) =>
                Reflect.apply(syncCollaborators, undefined, [
                  {
                    teamId: resource.teamId,
                    resourceId: resource._id,
                    resourceType: PerResourceTypeEnum.app,
                    collaborators: [],
                    oldParentCollaborators: [],
                    ...sessionOpts
                  }
                ])
            }
          ];

          for (const entry of requiredSessionEntries) {
            await expect(entry.invoke({})).rejects.toThrow(`${entry.name} requires tx`);
            await expect(entry.invoke({})).rejects.toBeInstanceOf(DbConfigurationError);
            await expect(entry.invoke({ tx: oceanbaseTx.session })).rejects.toBeInstanceOf(
              DbConfigurationError
            );
            await expect(entry.invoke({ tx: logDatasourceTx.session })).rejects.toBeInstanceOf(
              DbConfigurationError
            );
          }
        },
        { dialect: 'mongo' }
      );
    } finally {
      oceanbaseTx.dispose('aborted');
      logDatasourceTx.dispose('aborted');
    }

    // 真实副本集事务语义：子树传播失败时父级 ACL 与继承开关整笔回滚
    const users = await getFakeUsers(3);
    const teamId = String(users.owner.teamId);
    const ownerId = String(users.owner.tmbId);
    const readerId = String(users.members[0].tmbId);
    const writerId = String(users.members[1].tmbId);
    const parent = await createApp({
      user: users.owner,
      name: 'tx-parent',
      type: AppTypeEnum.folder
    });
    const child = await createApp({
      user: users.owner,
      name: 'tx-child',
      type: AppTypeEnum.folder,
      parentId: String(parent._id)
    });

    const { adapter } = createAppTreeAdapter();
    const parentCollaborators = [
      { tmbId: ownerId, permission: OwnerRoleVal },
      { tmbId: readerId, permission: ReadRoleVal }
    ];
    await runInTransaction(
      async (tx) => {
        const oldCollaborators = await injectRepo(ResourcePermissionRepoToken).findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(parent._id),
          tx
        });
        await resourcePermissionService.updateResourceCollaborators({
          resource: {
            _id: String(parent._id),
            teamId,
            type: parent.type,
            inheritPermission: true
          },
          resourceTreeAdapter: adapter,
          resourceType: PerResourceTypeEnum.app,
          oldCollaborators,
          newCollaborators: parentCollaborators,
          tx
        });
        await syncCollaborators({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(child._id),
          oldParentCollaborators: parentCollaborators,
          collaborators: [...parentCollaborators, { tmbId: writerId, permission: WriteRoleVal }],
          tx
        });
      },
      { dialect: 'mongo' }
    );

    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(child._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [readerId, ReadRoleVal],
        [writerId, WriteRoleVal]
      ])
    );

    const failingAdapter: WritableResourceTreePermissionAdapter = {
      findDirectChildren: async () => {
        throw new Error('simulated tree sync failure');
      },
      setInheritPermission: adapter.setInheritPermission
    };

    await expect(
      runInTransaction(
        async (tx) => {
          const oldChildClbs = await injectRepo(ResourcePermissionRepoToken).findByResource({
            teamId,
            resourceType: PerResourceTypeEnum.app,
            resourceId: String(child._id),
            tx
          });
          await resourcePermissionService.updateResourceCollaborators({
            resource: {
              _id: String(child._id),
              teamId,
              type: child.type,
              parentId: String(parent._id),
              inheritPermission: true
            },
            resourceTreeAdapter: failingAdapter,
            resourceType: PerResourceTypeEnum.app,
            oldCollaborators: oldChildClbs,
            newCollaborators: [{ tmbId: ownerId, permission: OwnerRoleVal }],
            parentCollaborators,
            tx
          });
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('simulated tree sync failure');

    // 回滚验证：child 的 inheritPermission 与 ACL 均保持原值，没有留下半提交状态
    await expect(
      injectRepo(AppRepoToken).findById({ id: String(child._id) })
    ).resolves.toMatchObject({
      inheritPermission: true
    });
    expect(
      toPermissionMap(
        await getResourceOwnedClbs({
          teamId,
          resourceId: String(child._id),
          resourceType: PerResourceTypeEnum.app
        })
      )
    ).toEqual(
      new Map([
        [ownerId, OwnerRoleVal],
        [readerId, ReadRoleVal],
        [writerId, WriteRoleVal]
      ])
    );
  });
});
