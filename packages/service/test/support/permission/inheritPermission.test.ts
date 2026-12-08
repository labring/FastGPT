import { DbConfigurationError } from '@fastgpt/dal/db/errors';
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
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  bridgeDbSessionToClientSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import {
  resumeInheritPermission,
  syncChildrenPermission
} from '@fastgpt/service/support/permission/inheritPermission';
import {
  createResourcePermissions,
  moveResourcePermissions,
  resumeResourcePermissionInheritance,
  syncResourceTreePermissions,
  updateResourceCollaborators,
  type ResourceTreePermissionAdapter,
  type WritableResourceTreePermissionAdapter
} from '@fastgpt/service/support/permission/resourcePermissionService';
import { resourcePermissionRepo } from '@fastgpt/service/support/permission/repository/resourcePermissionRepo';
import { getFakeUsers } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { describe, expect, it, vi } from 'vitest';

const toPermissionMap = (collaborators: { tmbId?: string; permission: number }[]) =>
  new Map(collaborators.map((collaborator) => [collaborator.tmbId, collaborator.permission]));

describe.sequential('resource permission inheritance', () => {
  it.each([true, false])(
    'scopes collection descendants to one dataset (root carries dataset=%s)',
    async (hasDataset) => {
      let calls = 0;
      const find = vi.fn((_match: unknown) => ({
        lean: () => ({
          session: vi
            .fn()
            .mockResolvedValue(
              calls++ === 0 ? [{ _id: 'child', parentId: 'root', inheritPermission: true }] : []
            )
        })
      }));
      const findOne = vi.fn(() => ({
        lean: () => ({ session: vi.fn().mockResolvedValue({ datasetId: 'dataset-id' }) })
      }));
      vi.spyOn(resourcePermissionRepo, 'findByResourceIdsAndCollaborators').mockResolvedValue([]);
      vi.spyOn(resourcePermissionRepo, 'patchResources').mockResolvedValue(undefined);
      try {
        await syncResourceTreePermissions({
          resource: {
            _id: 'root',
            teamId: 'team-id',
            type: 'folder',
            ...(hasDataset ? { datasetId: 'dataset-id' } : {})
          },
          resourceModel: { find, findOne } as any,
          resourceType: PerResourceTypeEnum.collection,
          oldParentCollaborators: [],
          newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
          session: {} as any
        });
        expect(find.mock.calls.map(([match]) => match)).toEqual([
          { teamId: 'team-id', datasetId: 'dataset-id', parentId: { $in: ['root'] } },
          { teamId: 'team-id', datasetId: 'dataset-id', parentId: { $in: ['child'] } }
        ]);
        expect(findOne).toHaveBeenCalledTimes(hasDataset ? 0 : 1);
      } finally {
        vi.restoreAllMocks();
      }
    }
  );

  it('does not traverse the team when the collection root cannot resolve a dataset', async () => {
    const find = vi.fn();
    const findOne = vi.fn(() => ({ lean: () => ({ session: vi.fn().mockResolvedValue(null) }) }));
    await expect(
      syncResourceTreePermissions({
        resource: { _id: 'missing-root', teamId: 'team-id', type: 'folder' },
        resourceModel: { find, findOne } as any,
        resourceType: PerResourceTypeEnum.collection,
        oldParentCollaborators: [],
        newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
        session: {} as any
      })
    ).rejects.toThrow('Collection dataset not found');
    expect(find).not.toHaveBeenCalled();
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
    mongoSessionRun(async (session) => {
      const app = await MongoApp.create({
        teamId: user.teamId,
        tmbId: user.tmbId,
        ...(parentId ? { parentId } : {}),
        name,
        type,
        inheritPermission
      });
      await createResourceDefaultCollaborators({
        resource: app,
        resourceType: PerResourceTypeEnum.app,
        session,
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

    await mongoSessionRun(async (session) => {
      await updateResourceCollaborators({
        resource: folder,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(folder._id),
          resourceType: PerResourceTypeEnum.app,
          session
        }),
        newCollaborators: parentCollaborators,
        session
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
    const find = vi.fn(() => {
      findCalls += 1;
      return {
        lean: vi.fn(() => ({
          session: vi.fn().mockResolvedValue(findCalls === 1 ? children : [])
        }))
      };
    });
    const findByResourceIdsAndCollaborators = vi
      .spyOn(resourcePermissionRepo, 'findByResourceIdsAndCollaborators')
      .mockResolvedValue([]);
    const patchResources = vi
      .spyOn(resourcePermissionRepo, 'patchResources')
      .mockResolvedValue(undefined);

    try {
      await syncResourceTreePermissions({
        resource: {
          _id: resourceId,
          teamId: 'team-id',
          type: AppTypeEnum.folder
        },
        resourceModel: { find } as any,
        resourceType: PerResourceTypeEnum.app,
        oldParentCollaborators: [],
        newParentCollaborators: [{ tmbId: 'owner-id', permission: OwnerRoleVal }],
        session: {} as any
      });
    } finally {
      vi.restoreAllMocks();
    }

    expect(find).toHaveBeenCalledTimes(2);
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
    const find = vi.fn(() => {
      findCalls += 1;
      return {
        lean: vi.fn(() => ({
          session: vi.fn().mockResolvedValue(findCalls === 1 ? children : [])
        }))
      };
    });
    const findByResourceIdsAndCollaborators = vi
      .spyOn(resourcePermissionRepo, 'findByResourceIdsAndCollaborators')
      .mockResolvedValue([
        { resourceId: 'update-child', tmbId: 'owner-id', permission: ReadRoleVal },
        { resourceId: 'delete-child', tmbId: 'removed-id', permission: ReadRoleVal }
      ] as any);
    const patchResources = vi
      .spyOn(resourcePermissionRepo, 'patchResources')
      .mockResolvedValue(undefined);

    try {
      await syncResourceTreePermissions({
        resource: {
          _id: 'folder-id',
          teamId: 'team-id',
          type: AppTypeEnum.folder
        },
        resourceModel: { find } as any,
        resourceType: PerResourceTypeEnum.app,
        oldParentCollaborators: [
          { tmbId: 'owner-id', permission: ReadRoleVal },
          { tmbId: 'removed-id', permission: ReadRoleVal }
        ],
        newParentCollaborators: [
          { tmbId: 'owner-id', permission: WriteRoleVal },
          { tmbId: 'added-id', permission: ReadRoleVal }
        ],
        session: {} as any
      });
    } finally {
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

    await mongoSessionRun(async (session) => {
      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          session
        }),
        newCollaborators: parentCollaborators,
        session
      });

      const inheritedChild = await MongoApp.create({
        teamId: users.owner.teamId,
        tmbId: users.members[0].tmbId,
        parentId: parent._id,
        name: 'created-inherited-child',
        type: AppTypeEnum.simple
      });
      await createResourcePermissions({
        resource: {
          _id: String(inheritedChild._id),
          type: inheritedChild.type,
          teamId: String(inheritedChild.teamId),
          parentId: String(parent._id)
        },
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(users.members[0].tmbId),
        session
      });

      const isolatedChild = await MongoApp.create({
        teamId: users.owner.teamId,
        tmbId: users.members[0].tmbId,
        parentId: parent._id,
        name: 'created-isolated-child',
        type: AppTypeEnum.simple,
        inheritPermission: false
      });
      await createResourcePermissions({
        resource: {
          _id: String(isolatedChild._id),
          type: isolatedChild.type,
          teamId: String(isolatedChild.teamId),
          parentId: String(parent._id),
          inheritPermission: false
        },
        resourceType: PerResourceTypeEnum.app,
        tmbId: String(users.members[0].tmbId),
        session
      });
    });

    const [inheritedChild, isolatedChild] = await MongoApp.find({
      teamId: users.owner.teamId,
      name: { $in: ['created-inherited-child', 'created-isolated-child'] }
    })
      .sort({ name: 1 })
      .lean();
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

    await mongoSessionRun(async (session) => {
      const oldCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(parent._id),
        resourceType: PerResourceTypeEnum.app,
        session
      });
      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators,
        newCollaborators: [
          ...oldCollaborators,
          { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
        ],
        session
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

    await mongoSessionRun(async (session) => {
      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          session
        }),
        newCollaborators: parentBefore,
        session
      });

      const childBefore = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(child._id),
        resourceType: PerResourceTypeEnum.app,
        session
      });
      await resourcePermissionRepo.replaceResource({
        teamId: String(users.owner.teamId),
        resourceType: PerResourceTypeEnum.app,
        resourceId: String(child._id),
        collaborators: [
          ...childBefore,
          { tmbId: String(users.members[2].tmbId), permission: ManageRoleVal }
        ],
        session
      });

      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: parentBefore,
        newCollaborators: [owner, extra],
        session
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

    await mongoSessionRun(async (session) => {
      const oldCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(parent._id),
        resourceType: PerResourceTypeEnum.app,
        session
      });
      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators,
        newCollaborators: [
          ...oldCollaborators,
          { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
        ],
        session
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

    await mongoSessionRun(async (session) => {
      const newParentCollaborators = [
        ...(await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(newParent._id),
          resourceType: PerResourceTypeEnum.app,
          session
        })),
        { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
      ];
      await resourcePermissionRepo.replaceResource({
        teamId: String(users.owner.teamId),
        resourceType: PerResourceTypeEnum.app,
        resourceId: String(newParent._id),
        collaborators: newParentCollaborators,
        session
      });

      const moved = await moveResourcePermissions({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: child.parentId,
          inheritPermission: child.inheritPermission
        },
        newParentId: String(newParent._id),
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        newParentCollaborators,
        session
      });
      expect(toPermissionMap(moved.collaborators)).toEqual(
        expect.objectContaining(toPermissionMap(newParentCollaborators))
      );

      await MongoApp.updateOne(
        { _id: child._id },
        { parentId: newParent._id, inheritPermission: false },
        { session }
      );
      await resumeResourcePermissionInheritance({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: newParent._id,
          inheritPermission: false
        },
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        session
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
    await expect(MongoApp.findById(child._id).lean()).resolves.toMatchObject({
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

    await mongoSessionRun(async (session) => {
      await updateResourceCollaborators({
        resource: parent,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators: await getResourceOwnedClbs({
          teamId: String(users.owner.teamId),
          resourceId: String(parent._id),
          resourceType: PerResourceTypeEnum.app,
          session
        }),
        newCollaborators: parentCollaborators,
        session
      });

      const childCollaborators = await getResourceOwnedClbs({
        teamId: String(users.owner.teamId),
        resourceId: String(child._id),
        resourceType: PerResourceTypeEnum.app,
        session
      });
      await resourcePermissionRepo.replaceResource({
        teamId: String(users.owner.teamId),
        resourceType: PerResourceTypeEnum.app,
        resourceId: String(child._id),
        collaborators: [
          ...childCollaborators,
          { tmbId: String(users.members[1].tmbId), permission: ManageRoleVal }
        ],
        session
      });

      const moved = await moveResourcePermissions({
        resource: {
          _id: String(child._id),
          type: child.type,
          teamId: String(child.teamId),
          parentId: child.parentId,
          inheritPermission: child.inheritPermission
        },
        newParentId: undefined,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        newParentCollaborators: [],
        session
      });

      expect(toPermissionMap(moved.collaborators)).toEqual(
        new Map([
          [String(users.owner.tmbId), OwnerRoleVal],
          [String(users.members[1].tmbId), ManageRoleVal]
        ])
      );
      await MongoApp.updateOne({ _id: child._id }, { parentId: null }, { session });
    });

    await expect(MongoApp.findById(child._id).lean()).resolves.toMatchObject({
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
      findDirectChildren: async ({ teamId, parentIds, tx }) => {
        const session = bridgeDbSessionToClientSession(tx, 'main');
        const rows = await MongoApp.find(
          { teamId, parentId: { $in: parentIds } },
          { _id: 1, parentId: 1, inheritPermission: 1 }
        )
          .lean()
          .session(session ?? null);
        return rows.map((row) => ({
          _id: String(row._id),
          parentId: row.parentId ? String(row.parentId) : null,
          inheritPermission: row.inheritPermission
        }));
      },
      setInheritPermission: async ({ teamId, resourceId, inheritPermission, tx }) => {
        setInheritCalls.push({
          teamId,
          resourceId,
          inheritPermission,
          hasTx: tx !== undefined
        });
        const session = bridgeDbSessionToClientSession(tx, 'main');
        await MongoApp.updateOne(
          { _id: resourceId, teamId },
          { inheritPermission },
          session ? { session } : undefined
        );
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
        const oldCollaborators = await resourcePermissionRepo.findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(parent._id),
          tx
        });
        await updateResourceCollaborators({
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
        const oldChildCollaborators = await resourcePermissionRepo.findByResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(childFolder._id),
          tx
        });
        await updateResourceCollaborators({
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
    await expect(MongoApp.findById(childFolder._id).lean()).resolves.toMatchObject({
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

    await expect(MongoApp.findById(childFolder._id).lean()).resolves.toMatchObject({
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
        await resourcePermissionRepo.replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.app,
          resourceId: String(targetParent._id),
          collaborators: targetParentCollaborators,
          tx
        });
        await moveResourcePermissions({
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
        await MongoApp.updateOne(
          { _id: childFolder._id, teamId },
          { parentId: targetParent._id },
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

    // 5. 通过 syncChildrenPermission + adapter + DbSession 同步子资源变更
    await runInTransaction(
      async (tx) => {
        await syncChildrenPermission({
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

  it('rejects invalid adapter/model combinations and mismatched sessions fail-closed', async () => {
    const readOnlyAdapter: ResourceTreePermissionAdapter = {
      findDirectChildren: vi.fn().mockResolvedValue([])
    };
    const resource = {
      _id: '64b7f4c2f1a2b3c4d5e6f7a1',
      teamId: '64b7f4c2f1a2b3c4d5e6f700',
      type: AppTypeEnum.folder
    };

    // 同时传 resourceTreeAdapter 与 resourceModel 或两者皆空时立即拒绝
    await expect(
      Reflect.apply(syncResourceTreePermissions, undefined, [
        {
          resource,
          resourceTreeAdapter: readOnlyAdapter,
          resourceModel: MongoApp,
          resourceType: PerResourceTypeEnum.app,
          oldParentCollaborators: [],
          newParentCollaborators: []
        }
      ])
    ).rejects.toThrow('not both');

    await expect(
      Reflect.apply(syncResourceTreePermissions, undefined, [
        {
          resource,
          resourceType: PerResourceTypeEnum.app,
          oldParentCollaborators: [],
          newParentCollaborators: []
        }
      ])
    ).rejects.toThrow('requires resourceTreeAdapter or resourceModel');

    // 写入口缺少 setInheritPermission 时在进入事务前立即拒绝
    await expect(
      Reflect.apply(updateResourceCollaborators, undefined, [
        {
          resource,
          resourceTreeAdapter: readOnlyAdapter,
          resourceType: PerResourceTypeEnum.app,
          oldCollaborators: [],
          newCollaborators: []
        }
      ])
    ).rejects.toThrow('setInheritPermission');

    await expect(
      Reflect.apply(resumeResourcePermissionInheritance, undefined, [
        {
          resource,
          resourceTreeAdapter: readOnlyAdapter,
          resourceType: PerResourceTypeEnum.app
        }
      ])
    ).rejects.toThrow('setInheritPermission');

    // 双会话不一致与跨方言 tx 在 affectedCollaborators 为空早退之前即被拒绝
    const otherSession = await connectionMongo.startSession();
    const oceanbaseTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });
    try {
      await runInTransaction(
        async (tx: DbSession) => {
          await expect(
            syncResourceTreePermissions({
              resource,
              resourceTreeAdapter: readOnlyAdapter,
              resourceType: PerResourceTypeEnum.app,
              oldParentCollaborators: [],
              newParentCollaborators: [],
              session: otherSession,
              tx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
        },
        { dialect: 'mongo' }
      );

      await expect(
        syncResourceTreePermissions({
          resource,
          resourceTreeAdapter: readOnlyAdapter,
          resourceType: PerResourceTypeEnum.app,
          oldParentCollaborators: [],
          newParentCollaborators: [],
          tx: oceanbaseTx.session
        })
      ).rejects.toBeInstanceOf(DbConfigurationError);
    } finally {
      oceanbaseTx.dispose('aborted');
      await otherSession.endSession();
    }
  });
});
