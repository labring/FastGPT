import handler from '@/pages/api/core/dataset/resumeInheritPermission';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  findResourcePermissions,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { clearTeamAuditCollection, findOneTeamAuditDoc } from '@test/utils/teamAuditFixture';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/support/user/audit/util');

describe('resume dataset inherit permission api', () => {
  beforeEach(async () => {
    await clearTeamAuditCollection();
  });

  it('restores inheritance for a root dataset and persists the flag', async () => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'resume-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        inheritPermission: false
      }
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { datasetId: String(dataset._id) }
    });

    expect(res.code).toBe(200);
    await expect(injectRepo(DatasetRepoToken).findById({ id: dataset._id })).resolves.toMatchObject(
      {
        inheritPermission: true
      }
    );

    await vi.waitFor(async () => {
      const audit = await findOneTeamAuditDoc({
        teamId: users.owner.teamId,
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION
      });
      expect(audit?.metadata).toEqual({ targetResource: 'resume-dataset' });
    });
  });

  it('rejects a caller without dataset manage permission', async () => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'protected-resume-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        inheritPermission: false
      }
    });

    const res = await Call(handler, {
      auth: users.members[0],
      body: { datasetId: String(dataset._id) }
    });

    expect(res.code).not.toBe(200);
    await expect(injectRepo(DatasetRepoToken).findById({ id: dataset._id })).resolves.toMatchObject(
      {
        inheritPermission: false
      }
    );
  });

  it('restores inheritance for a child dataset and materializes the parent ACL', async () => {
    const users = await getFakeUsers(2);
    const parent = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'resume-child-dataset-parent',
        type: DatasetTypeEnum.folder,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId)
      }
    });
    const child = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'resume-child-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        parentId: parent._id,
        inheritPermission: false
      }
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: String(parent._id),
        tmbId: users.owner.tmbId,
        permission: OwnerRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: String(parent._id),
        tmbId: users.members[0].tmbId,
        permission: ReadRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: String(child._id),
        tmbId: users.owner.tmbId,
        permission: OwnerRoleVal
      }
    ]);

    const res = await Call(handler, {
      auth: users.owner,
      body: { datasetId: String(child._id) }
    });

    expect(res.code).toBe(200);
    await expect(injectRepo(DatasetRepoToken).findById({ id: child._id })).resolves.toMatchObject({
      inheritPermission: true
    });
    await expect(
      findResourcePermissions({
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: String(child._id)
      })
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: users.owner.tmbId, permission: OwnerRoleVal }),
        expect.objectContaining({ tmbId: users.members[0].tmbId, permission: ReadRoleVal })
      ])
    );
  });

  it('writes a RESUME_INHERIT_PERMISSION audit after success', async () => {
    const root = await getRootUser();
    const parent = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'parent',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModelId: 'test-model'
      }
    });
    const folder = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'folder',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModelId: 'test-model',
        parentId: parent._id,
        inheritPermission: false
      }
    });

    const res = await Call(handler, {
      auth: root,
      body: { datasetId: String(folder._id) }
    });

    expect(res.code).toBe(200);

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: root.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION
        });
        expect(audit).not.toBeNull();
        expect(audit?.tmbId).toBeDefined();
        expect(audit?.resources).toEqual([
          expect.objectContaining({
            type: 'dataset',
            id: String(folder._id),
            name: 'folder'
          })
        ]);
        expect(audit?.metadata).toEqual({
          targetResource: 'folder',
          parentResource: 'parent'
        });
      },
      { timeout: 5000 }
    );
  });
});
