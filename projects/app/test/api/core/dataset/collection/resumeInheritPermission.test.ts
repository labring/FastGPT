import handler from '@/pages/api/core/dataset/collection/resumeInheritPermission';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { CreateDatasetCollectionWriteInput } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  clearTeamAuditCollection,
  countTeamAuditDocs,
  findOneTeamAuditDoc
} from '@test/utils/teamAuditFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/support/user/audit/util');

const createCollectionDoc = async (
  item: Omit<CreateDatasetCollectionWriteInput, 'nameSortKey'>
) => {
  const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [{ ...item, nameSortKey: buildDatasetCollectionNameSortKey(item.name) }]
  });
  return created;
};

describe('resume collection inherit permission api', () => {
  it('does not restore permissions or write audit logs without manage permission', async () => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'denied-audit-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModelId: 'test-model',
        collectionPermissionEnabled: true
      }
    });
    const collection = await createCollectionDoc({
      name: 'denied-audit-collection',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: users.members[0],
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).not.toBe(200);
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
    ).resolves.toMatchObject({
      inheritPermission: false
    });
    await expect(countTeamAuditDocs({ teamId: users.owner.teamId })).resolves.toBe(0);
  });

  beforeEach(async () => {
    await clearTeamAuditCollection();
  });

  it('writes the dedicated collection event without a generic inheritance event', async () => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'audit-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModelId: 'test-model',
        collectionPermissionEnabled: true
      }
    });
    const collection = await createCollectionDoc({
      name: 'audit-collection',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).toBe(200);
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
    ).resolves.toMatchObject({
      inheritPermission: true
    });

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: users.owner.teamId,
          event: DatasetAuditEventEnum.DATASET_COLLECTION_PERMISSION_INHERITANCE_RESUME
        });
        expect(audit).not.toBeNull();
        expect(audit?.resources).toEqual([
          {
            type: 'collection',
            id: String(collection._id),
            name: 'audit-collection',
            datasetId: new Types.ObjectId(dataset._id),
            collectionType: collection.type
          }
        ]);
        expect(audit?.metadata).toEqual({
          parentResource: 'audit-dataset'
        });
        await expect(
          countTeamAuditDocs({
            teamId: users.owner.teamId,
            event: AuditEventEnum.RESUME_INHERIT_PERMISSION
          })
        ).resolves.toBe(0);
      },
      { timeout: 5000 }
    );
  });

  it('rejects a managed dataset without changing inheritance', async () => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'managed-resume-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModelId: 'test-model',
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    const collection = await createCollectionDoc({
      name: 'managed-resume-collection',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).not.toBe(200);
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
    ).resolves.toMatchObject({
      inheritPermission: false
    });
  });

  it.each([true, false])('records the available parent name (%s)', async (parentExists) => {
    const users = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'nested-audit-dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModelId: 'test-model',
        collectionPermissionEnabled: true
      }
    });
    const parent = await createCollectionDoc({
      name: 'audit-folder',
      type: DatasetCollectionTypeEnum.folder,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id,
      inheritPermission: true
    });
    const collection = await createCollectionDoc({
      name: 'nested-audit-collection',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id,
      parentId: parent._id,
      inheritPermission: false
    });

    if (!parentExists) {
      await injectRepo(DatasetCollectionRepoToken).deleteByIds({ collectionIds: [parent._id] });
    }

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).toBe(200);

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: users.owner.teamId,
          event: DatasetAuditEventEnum.DATASET_COLLECTION_PERMISSION_INHERITANCE_RESUME
        });
        expect(audit?.resources).toEqual([
          {
            type: 'collection',
            id: String(collection._id),
            name: 'nested-audit-collection',
            datasetId: new Types.ObjectId(dataset._id),
            collectionType: collection.type
          }
        ]);
        expect(audit?.metadata ?? {}).toEqual({
          ...(parentExists ? { parentResource: 'audit-folder' } : {})
        });
      },
      { timeout: 5000 }
    );
  });
});
