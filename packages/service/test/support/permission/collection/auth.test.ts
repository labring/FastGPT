import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  getCollectionPermissionMap,
  getReadableCollectionIds,
  type CollectionPermissionItemType
} from '@fastgpt/service/support/permission/collection/auth';
import { getFakeUsers } from '@test/datas/users';
import { describe, expect, it } from 'vitest';

describe('collection permission batch resolution', () => {
  it('returns readable collection IDs and resolves their effective roles', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const datasetId = createEntityId();
    const deniedCollectionId = createEntityId();
    const groupCollectionId = createEntityId();
    const groupId = createEntityId();
    const collections: CollectionPermissionItemType[] = [
      {
        _id: deniedCollectionId,
        datasetId,
        tmbId: users.owner.tmbId,
        parentId: null,
        inheritPermission: false,
        type: DatasetCollectionTypeEnum.file
      },
      {
        _id: groupCollectionId,
        datasetId,
        tmbId: users.owner.tmbId,
        parentId: null,
        inheritPermission: false,
        type: DatasetCollectionTypeEnum.file
      }
    ];

    await injectRepo(ResourcePermissionRepoToken).insertResources({
      teamId: users.owner.teamId,
      resourceType: PerResourceTypeEnum.collection,
      resources: [
        {
          resourceId: deniedCollectionId,
          collaborators: [
            { tmbId: member.tmbId, permission: ReadRoleVal },
            { groupId, permission: ReadRoleVal }
          ]
        },
        {
          resourceId: groupCollectionId,
          collaborators: [{ groupId, permission: ReadRoleVal }]
        }
      ]
    });

    const permissionMap = await getCollectionPermissionMap({
      collections,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      groupIds: [groupId],
      orgIds: []
    });
    expect(permissionMap.get(deniedCollectionId)).toBe(ReadRoleVal);
    expect(permissionMap.get(groupCollectionId)).toBe(ReadRoleVal);

    const readableIds = await getReadableCollectionIds({
      collections,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      groupIds: [groupId],
      orgIds: [],
      datasetPermission: ReadRoleVal,
      collectionPermissionEnabled: true
    });
    expect(new Set(readableIds)).toEqual(new Set([deniedCollectionId, groupCollectionId]));
  });
});
