import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';

import updateHandler from '@/pages/api/core/app/update';
import moveHandler from '@/pages/api/core/app/batch/move';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { appResourceTreePermissionAdapter } from '@fastgpt/service/core/app/service';
import {
  deleteAppDocs,
  findAppById,
  findAppDocs,
  insertAppDoc,
  updateOneAppDoc
} from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, it, expect, beforeEach } from 'vitest';

const toPermissionRows = (collaborators: { tmbId?: unknown; permission: number }[]) =>
  collaborators
    .map((collaborator) => ({
      tmbId: String(collaborator.tmbId),
      permission: collaborator.permission
    }))
    .sort((a, b) => a.tmbId.localeCompare(b.tmbId));

const createAppWithOwnerSnapshot = async ({
  teamId,
  tmbId,
  name,
  type
}: {
  teamId: string;
  tmbId: string;
  name: string;
  type: AppTypeEnum;
}) => {
  const app = await insertAppDoc({ teamId, tmbId, name, type, modules: [] });
  await mongoSessionRun((session) =>
    createResourceDefaultCollaborators({
      resource: {
        _id: String(app._id),
        type: app.type,
        teamId: String(app.teamId)
      },
      resourceType: PerResourceTypeEnum.app,
      tmbId: String(app.tmbId),
      session
    })
  );
  return app;
};

const setAppCollaborators = async ({
  appId,
  teamId,
  type,
  collaborators
}: {
  appId: string;
  teamId: string;
  type: string;
  collaborators: { tmbId: string; permission: number }[];
}) => {
  await mongoSessionRun(async (session) => {
    await resourcePermissionService.updateResourceCollaborators({
      resource: { _id: appId, type, teamId },
      resourceTreeAdapter: appResourceTreePermissionAdapter,
      resourceType: PerResourceTypeEnum.app,
      oldCollaborators: await getResourceOwnedClbs({
        teamId,
        resourceId: appId,
        resourceType: PerResourceTypeEnum.app,
        session
      }),
      newCollaborators: collaborators,
      session
    });
  });
};

describe('move app', () => {
  beforeEach(async () => {
    await deleteAppDocs({});
  });

  it('keeps an independent app isolated when moved into a shared folder', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: AppTypeEnum.folder
    });
    await setAppCollaborators({
      appId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const app = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-app',
      type: AppTypeEnum.simple
    });
    await updateOneAppDoc({ filter: { _id: app._id }, update: { inheritPermission: false } });

    const res = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: { parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await findAppById(app._id);
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(false);

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(app._id),
        resourceType: PerResourceTypeEnum.app
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );
  });

  it('merges the target folder collaborators when an inheriting app is moved', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: AppTypeEnum.folder
    });
    await setAppCollaborators({
      appId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const app = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'inheriting-app',
      type: AppTypeEnum.simple
    });

    const res = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: { parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await findAppById(app._id);
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(true);

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(app._id),
        resourceType: PerResourceTypeEnum.app
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ])
    );
  });

  it.each([null, ''])(
    'keeps an independent app isolated when moved back to root (%s) and enforces team create permission',
    async (rootParentId) => {
      const { owner, members } = await getFakeUsers(1);
      const member = members[0];
      const teamId = String(owner.teamId);

      const folder = await createAppWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'folder',
        type: AppTypeEnum.folder
      });
      await setAppCollaborators({
        appId: String(folder._id),
        teamId,
        type: folder.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: OwnerRoleVal }
        ]
      });
      const app = await createAppWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'independent-app',
        type: AppTypeEnum.simple
      });
      await setAppCollaborators({
        appId: String(app._id),
        teamId,
        type: app.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ]
      });
      await updateOneAppDoc({
        filter: { _id: app._id },
        update: { parentId: String(folder._id), inheritPermission: false }
      });

      const denied = await Call(updateHandler, {
        auth: member,
        query: { appId: String(app._id) },
        body: { parentId: rootParentId }
      });
      expect(denied.code).not.toBe(200);

      const res = await Call(updateHandler, {
        auth: owner,
        query: { appId: String(app._id) },
        body: { parentId: rootParentId }
      });

      expect(res.error).toBeUndefined();
      expect(res.code).toBe(200);

      const updated = await findAppById(app._id);
      expect(updated?.parentId ?? null).toBeNull();
      expect(updated?.inheritPermission).toBe(false);

      await expect(
        getResourceOwnedClbs({
          teamId,
          resourceId: String(app._id),
          resourceType: PerResourceTypeEnum.app
        }).then(toPermissionRows)
      ).resolves.toEqual(
        toPermissionRows([
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ])
      );
    }
  );

  it('rebases folder ancestor paths on moves and rejects cross-tree folder moves', async () => {
    const { owner } = await getFakeUsers(1);
    const rootFolder = await insertAppDoc({
      name: 'root-folder',
      type: AppTypeEnum.folder,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const movingFolder = await insertAppDoc({
      name: 'moving-folder',
      type: AppTypeEnum.folder,
      parentId: rootFolder._id,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      inheritPermission: false,
      ancestorIds: [rootFolder._id]
    });
    const childFolder = await insertAppDoc({
      name: 'child-folder',
      type: AppTypeEnum.folder,
      parentId: movingFolder._id,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      ancestorIds: [rootFolder._id, movingFolder._id]
    });
    const leaf = await insertAppDoc({
      name: 'leaf-app',
      type: AppTypeEnum.workflow,
      parentId: childFolder._id,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const toolFolder = await insertAppDoc({
      name: 'tool-folder',
      type: AppTypeEnum.toolFolder,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    const moved = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(movingFolder._id) },
      body: { parentId: null }
    });
    expect(moved.error).toBeUndefined();
    expect(await findAppById(movingFolder._id)).toMatchObject({
      parentId: null,
      ancestorIds: []
    });
    const updatedChildFolder = await findAppById(childFolder._id);
    expect(String(updatedChildFolder?.parentId)).toBe(String(movingFolder._id));
    expect(updatedChildFolder?.ancestorIds?.map(String)).toEqual([String(movingFolder._id)]);
    expect(await findAppById(leaf._id)).not.toHaveProperty('ancestorIds');

    const crossTreeMove = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(movingFolder._id) },
      body: { parentId: String(toolFolder._id) }
    });
    // 跨树移动被明确识别为父文件夹类型不匹配，而不是笼统的参数错误。
    expect(crossTreeMove.error).toBe(AppErrEnum.parentFolderTypeMismatch);
    expect(await findAppById(movingFolder._id)).toMatchObject({
      parentId: null,
      ancestorIds: []
    });
  });

  it('rebases inherited folder paths when a folder moves under another tree', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const createFolder = (name: string) =>
      createAppWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name,
        type: AppTypeEnum.folder
      });
    const targetRoot = await createFolder('target-root');
    const targetParent = await createFolder('target-parent');
    await updateOneAppDoc({
      filter: { _id: targetParent._id },
      update: { $set: { parentId: targetRoot._id, ancestorIds: [targetRoot._id] } }
    });
    const sourceRoot = await createFolder('source-root');
    const movingFolder = await createFolder('moving-folder');
    await updateOneAppDoc({
      filter: { _id: movingFolder._id },
      update: { $set: { parentId: sourceRoot._id, ancestorIds: [sourceRoot._id] } }
    });
    const descendant = await createFolder('descendant-folder');
    await updateOneAppDoc({
      filter: { _id: descendant._id },
      update: {
        $set: { parentId: movingFolder._id, ancestorIds: [sourceRoot._id, movingFolder._id] }
      }
    });

    const response = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(movingFolder._id) },
      body: { parentId: String(targetParent._id) }
    });
    expect(response.error).toBeUndefined();

    const moved = await findAppById(movingFolder._id);
    const movedDescendant = await findAppById(descendant._id);
    expect(moved?.ancestorIds?.map(String)).toEqual([
      String(targetRoot._id),
      String(targetParent._id)
    ]);
    expect(movedDescendant?.ancestorIds?.map(String)).toEqual([
      String(targetRoot._id),
      String(targetParent._id),
      String(movingFolder._id)
    ]);
    expect(String(movedDescendant?.parentId)).toBe(String(movingFolder._id));
  });

  it('keeps independent apps isolated during batch move', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'batch-target-folder',
      type: AppTypeEnum.folder
    });
    await setAppCollaborators({
      appId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const independentApp = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-app',
      type: AppTypeEnum.simple
    });
    await updateOneAppDoc({
      filter: { _id: independentApp._id },
      update: { inheritPermission: false }
    });

    const inheritingApp = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'inheriting-app',
      type: AppTypeEnum.simple
    });

    const res = await Call(moveHandler, {
      auth: owner,
      body: {
        ids: [String(independentApp._id), String(inheritingApp._id)],
        parentId: String(target._id)
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    expect(res.data.successIds).toEqual(
      expect.arrayContaining([String(independentApp._id), String(inheritingApp._id)])
    );

    const updatedIndependent = await findAppById(independentApp._id);
    expect(String(updatedIndependent?.parentId)).toBe(String(target._id));
    expect(updatedIndependent?.inheritPermission).toBe(false);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(independentApp._id),
        resourceType: PerResourceTypeEnum.app
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );

    const updatedInheriting = await findAppById(inheritingApp._id);
    expect(String(updatedInheriting?.parentId)).toBe(String(target._id));
    expect(updatedInheriting?.inheritPermission).toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(inheritingApp._id),
        resourceType: PerResourceTypeEnum.app
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ])
    );
  });

  it('rejects moving a root app when the member only has read permission on it', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.team,
      teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamAppCreatePermissionVal
    });

    const app = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'root-app',
      type: AppTypeEnum.simple
    });
    await setAppCollaborators({
      appId: String(app._id),
      teamId,
      type: app.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const memberFolder = await createAppWithOwnerSnapshot({
      teamId,
      tmbId: String(member.tmbId),
      name: 'member-folder',
      type: AppTypeEnum.folder
    });

    const res = await Call(updateHandler, {
      auth: member,
      query: { appId: String(app._id) },
      body: { parentId: String(memberFolder._id) }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(AppErrEnum.unAuthApp);

    const unchanged = await findAppById(app._id);
    expect(unchanged?.parentId ?? null).toBeNull();
  });
});

describe('configured move depth', () => {
  it.each([AppTypeEnum.folder, AppTypeEnum.toolFolder])(
    'enforces configured depth for %s moves',
    async (folderType) => {
      const { owner } = await getFakeUsers(1);
      const scope = { teamId: owner.teamId, tmbId: owner.tmbId };
      const targets: string[] = [];
      for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth; i++) {
        const folder = await insertAppDoc({
          ...scope,
          name: `target-${i}`,
          type: folderType,
          parentId: targets.at(-1) ?? null,
          ancestorIds: [...targets]
        });
        targets.push(String(folder._id));
      }
      const oldParent = await insertAppDoc({ ...scope, name: 'old-parent', type: folderType });
      const moving = await insertAppDoc({
        ...scope,
        name: 'moving',
        type: folderType,
        parentId: oldParent._id,
        ancestorIds: [oldParent._id],
        inheritPermission: false
      });
      const child = await insertAppDoc({
        ...scope,
        name: 'child',
        type: folderType,
        parentId: moving._id,
        ancestorIds: [oldParent._id, moving._id],
        inheritPermission: false
      });
      const snapshot = () =>
        findAppDocs({ _id: { $in: [moving._id, child._id] } }, { sort: { _id: 1 } }).then((docs) =>
          docs.map(({ _id, parentId, ancestorIds }) => ({ _id, parentId, ancestorIds }))
        );
      const before = await snapshot();
      const move = (id: string, parentId: string | null) =>
        Call(updateHandler, { auth: owner, query: { appId: String(id) }, body: { parentId } });
      const denied = await move(String(moving._id), targets.at(-2)!);
      expect(denied.error).toBe(CommonErrEnum.folderMoveDepthLimit);
      expect(await snapshot()).toEqual(before);

      const parentIds = targets.slice(0, -2);
      const moved = await move(String(moving._id), parentIds.at(-1) ?? null);
      expect(moved.code).toBe(200);
      expect((await findAppById(moving._id))?.ancestorIds?.map(String)).toEqual(parentIds);
      expect((await findAppById(child._id))?.ancestorIds?.map(String)).toEqual([
        ...parentIds,
        String(moving._id)
      ]);
      const leaf = await insertAppDoc({
        ...scope,
        name: 'leaf-at-limit',
        type:
          folderType === AppTypeEnum.toolFolder ? AppTypeEnum.workflowTool : AppTypeEnum.workflow,
        inheritPermission: false
      });
      expect((await move(String(leaf._id), targets.at(-1)!)).code).toBe(200);
      expect(String((await findAppById(leaf._id))?.parentId)).toBe(targets.at(-1));
    }
  );

  it('ignores legacy unknown-type leaf children during folder move depth checks', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);

    const targetFolder = await createAppWithOwnerSnapshot({
      teamId,
      tmbId,
      name: 'target-folder',
      type: AppTypeEnum.folder
    });
    const movingFolder = await createAppWithOwnerSnapshot({
      teamId,
      tmbId,
      name: 'moving-folder',
      type: AppTypeEnum.folder
    });
    const legacyLeaf = await insertAppDoc({
      teamId,
      tmbId,
      name: 'legacy-unknown-leaf',
      parentId: movingFolder._id,
      type: 'legacy_unknown_leaf'
    });

    const res = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(movingFolder._id) },
      body: { parentId: String(targetFolder._id) }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(String((await findAppById(movingFolder._id))?.parentId)).toBe(String(targetFolder._id));
    expect(String((await findAppById(legacyLeaf._id))?.parentId)).toBe(String(movingFolder._id));
  });
});
