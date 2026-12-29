import { describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { updateCollectionCollaboratorsWithAuth } from '@fastgpt/service/support/permission/collection/collaborator';

/** 建一个托管 dataset 及其 collection，并写入一条现有 ACL 用于观察是否被改写。 */
const createManagedCollection = async ({ permissionSync }: { permissionSync: boolean }) => {
  const teamId = createEntityId();
  const tmbId = createEntityId();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId,
      name: 'collaborator-guard',
      type: DatasetTypeEnum.dataset,
      collectionPermissionEnabled: true,
      apiDatasetServer: {
        apiServer: { baseUrl: 'https://example.com' },
        permissionSync
      }
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        datasetId: String(dataset._id),
        tmbId,
        name: 'file',
        nameSortKey: buildDatasetCollectionNameSortKey('file'),
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: false
      }
    ]
  });
  await injectRepo(ResourcePermissionRepoToken).insertResources({
    teamId,
    resourceType: PerResourceTypeEnum.collection,
    resources: [
      {
        resourceId: String(collection._id),
        collaborators: [{ tmbId, permission: OwnerRoleVal }]
      }
    ]
  });
  return { teamId, tmbId, datasetId: String(dataset._id), collection };
};

describe('updateCollectionCollaboratorsWithAuth permission sync guard', () => {
  it('rejects collaborator writes on a managed dataset without touching ACL', async () => {
    const { teamId, tmbId, datasetId, collection } = await createManagedCollection({
      permissionSync: true
    });
    const authorize = vi.fn();

    await expect(
      updateCollectionCollaboratorsWithAuth({
        collection: {
          _id: String(collection._id),
          type: collection.type,
          teamId,
          parentId: null,
          datasetId,
          tmbId,
          inheritPermission: false
        },
        collaborators: [],
        authorize
      })
    ).rejects.toBe(DatasetErrEnum.permissionSyncManaged);

    expect(authorize).not.toHaveBeenCalled();
    const rows = await injectRepo(ResourcePermissionRepoToken).findByResourceIds({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: [String(collection._id)]
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].permission).toBe(OwnerRoleVal);
  });

  it('still allows collaborator writes on a manually enabled dataset', async () => {
    const { teamId, tmbId, datasetId, collection } = await createManagedCollection({
      permissionSync: false
    });

    const result = await updateCollectionCollaboratorsWithAuth({
      collection: {
        _id: String(collection._id),
        type: collection.type,
        teamId,
        parentId: null,
        datasetId,
        tmbId,
        inheritPermission: false
      },
      collaborators: [{ tmbId, permission: OwnerRoleVal }],
      authorize: vi.fn()
    });

    expect(result.updated).toBe(false);
  });

  it('rejects stale owner snapshots after Dataset lock and blocks writing personal ACLs for leave members', async () => {
    const { teamId, tmbId, datasetId, collection } = await createManagedCollection({
      permissionSync: false
    });
    const staleOwnerId = createEntityId();
    const authorize = vi.fn();

    // 1. 快照中的 tmbId 与锁后重读的集合权威 Owner 不一致 -> 报 ownerTransferConflict，不调用 authorize，不写 ACL。
    await expect(
      updateCollectionCollaboratorsWithAuth({
        collection: {
          _id: String(collection._id),
          type: collection.type,
          teamId,
          parentId: null,
          datasetId,
          tmbId: staleOwnerId,
          inheritPermission: false
        },
        collaborators: [{ tmbId: staleOwnerId, permission: OwnerRoleVal }],
        authorize
      })
    ).rejects.toBe(TeamErrEnum.ownerTransferConflict);
    expect(authorize).not.toHaveBeenCalled();

    // 2. 尝试向已离职（leave）成员写入/回写个人 ACL -> 报 userNotActive 且不改写现有 ACL。
    const leftMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId,
        userId: createEntityId(),
        name: 'Left Collaborator',
        nameSortKey: buildTeamMemberNameSortKey('Left Collaborator'),
        status: TeamMemberStatusEnum.leave
      }
    });
    await expect(
      updateCollectionCollaboratorsWithAuth({
        collection: {
          _id: String(collection._id),
          type: collection.type,
          teamId,
          parentId: null,
          datasetId,
          tmbId,
          inheritPermission: false
        },
        collaborators: [
          { tmbId, permission: OwnerRoleVal },
          { tmbId: leftMember._id, permission: WriteRoleVal }
        ],
        authorize
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);

    const rows = await injectRepo(ResourcePermissionRepoToken).findByResourceIds({
      teamId,
      resourceType: PerResourceTypeEnum.collection,
      resourceIds: [String(collection._id)]
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].tmbId).toBe(tmbId);
    expect(rows[0].permission).toBe(OwnerRoleVal);
  });
});
