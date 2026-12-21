import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  getReadableCollectionIds,
  resolveReadableCollectionIds
} from '@fastgpt/service/support/permission/collection/auth';
import { createCollectionPermission } from '@fastgpt/service/support/permission/collection/controller';
import { enableDatasetCollectionPermissions } from '@fastgpt/service/support/permission/collection/enable';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getFakeUsers } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { describe, expect, it } from 'vitest';

/**
 * NFR-8（越权召回 = 0）：检索前置的「可读 collection 集合」解析。
 *
 * `resolveReadableCollectionIds` 是检索唯一授权集合来源，契约：
 *  - `undefined`：无需 collection 级过滤（关闭态短路 / 团队 owner / 可读集合覆盖全部候选）；
 *  - `string[]`：真子集，只能召回这些 file collection；
 *  - `[]`：无可读集合 → 召回侧必须返回空结果（`multiQueryRecall` 直接短路不查库）。
 */

type User = parseHeaderCertRet;

const createDataset = async ({ user }: { user: User }) =>
  runInTransaction(async (tx) => {
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'readable-recall-dataset'
      }
    });
    await createResourceDefaultCollaborators({
      resource: {
        _id: String(dataset._id),
        type: dataset.type,
        teamId: String(dataset.teamId)
      },
      resourceType: PerResourceTypeEnum.dataset,
      tx,
      tmbId: String(user.tmbId)
    });
    return dataset;
  });

const createCollection = async ({
  user,
  datasetId,
  name,
  type = DatasetCollectionTypeEnum.file
}: {
  user: User;
  datasetId: string;
  name: string;
  type?: DatasetCollectionTypeEnum;
}) =>
  runInTransaction(async (tx) => {
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId,
          type,
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name)
        }
      ]
    });
    await createCollectionPermission({
      resource: {
        _id: String(collection._id),
        type: collection.type,
        teamId: String(collection.teamId),
        parentId: collection.parentId ? String(collection.parentId) : undefined,
        datasetId: String(collection.datasetId),
        tmbId: String(collection.tmbId),
        inheritPermission: collection.inheritPermission
      },
      tmbId: String(user.tmbId),
      tx
    });
    return collection;
  });

/** 直接写 ACL 行，模拟「成员对该 file collection 有个人 read 权限」。 */
const grantCollectionRead = ({
  teamId,
  collectionId,
  tmbId
}: {
  teamId: string;
  collectionId: string;
  tmbId: string;
}) =>
  insertResourcePermissionDoc({
    teamId,
    resourceType: PerResourceTypeEnum.collection,
    resourceId: collectionId,
    tmbId,
    permission: ReadRoleVal
  });

describe.sequential('resolveReadableCollectionIds', () => {
  it('skips collection filtering while the dataset switch is disabled', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    await createCollection({ user: users.owner, datasetId, name: 'file-a' });
    await createCollection({ user: users.owner, datasetId, name: 'file-b' });

    // 关闭态（默认）：读路径短路到 dataset 有效权限，不做 collection 级过滤。
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.members[0].tmbId)
      })
    ).resolves.toBeUndefined();
  });

  it('returns only the readable file collections for a member', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    const readableFile = await createCollection({ user: users.owner, datasetId, name: 'readable' });
    const hiddenFile = await createCollection({ user: users.owner, datasetId, name: 'hidden' });
    const folder = await createCollection({
      user: users.owner,
      datasetId,
      name: 'folder',
      type: DatasetCollectionTypeEnum.folder
    });

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await grantCollectionRead({
      teamId,
      collectionId: String(readableFile._id),
      tmbId: String(users.members[0].tmbId)
    });

    const readableIds = await resolveReadableCollectionIds({
      teamId,
      datasetIds: [datasetId],
      tmbId: String(users.members[0].tmbId)
    });

    // 真子集只包含获授权的 file collection：不可读文件与 folder 都不在授权集合内。
    expect(readableIds).toEqual([String(readableFile._id)]);
    expect(readableIds).not.toContain(String(hiddenFile._id));
    expect(readableIds).not.toContain(String(folder._id));
  });

  it('returns an empty readable set when the member can read no file collection', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    await createCollection({ user: users.owner, datasetId, name: 'file-a' });
    await createCollection({ user: users.owner, datasetId, name: 'file-b' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });

    // 空数组 = 无可读集合：检索侧据此直接返回空结果（不回退为「全部可读」）。
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.members[0].tmbId)
      })
    ).resolves.toEqual([]);
  });

  it('skips filtering when the member can read every file collection', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    const fileA = await createCollection({ user: users.owner, datasetId, name: 'file-a' });
    const fileB = await createCollection({ user: users.owner, datasetId, name: 'file-b' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await grantCollectionRead({
      teamId,
      collectionId: String(fileA._id),
      tmbId: String(users.members[0].tmbId)
    });
    await grantCollectionRead({
      teamId,
      collectionId: String(fileB._id),
      tmbId: String(users.members[0].tmbId)
    });

    // 可读并集覆盖全部 file collection → undefined（避免下发上万 ID 的长过滤条件）。
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.members[0].tmbId)
      })
    ).resolves.toBeUndefined();
  });

  it('skips collection filtering for a team owner', async () => {
    const users = await getFakeUsers(1);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    await createCollection({ user: users.owner, datasetId, name: 'file-a' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });

    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.owner.tmbId)
      })
    ).resolves.toBeUndefined();
  });

  it('honours file ACL for a team owner when ignoreTeamOwner is set', async () => {
    const users = await getFakeUsers(1);
    const teamId = String(users.owner.teamId);
    const member = users.members[0];
    // dataset 与文件都归 member：快照里的 owner 行只属于 member，团队 owner 没有任何 collection ACL
    const dataset = await createDataset({ user: member });
    const datasetId = String(dataset._id);
    await createCollection({ user: member, datasetId, name: 'member-file' });
    await enableDatasetCollectionPermissions({ teamId, datasetId });

    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.owner.tmbId),
        ignoreTeamOwner: true
      })
    ).resolves.toEqual([]);
  });

  it('filters collection ACL for a team manager instead of bypassing it', async () => {
    const users = await getFakeUsers(1);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    const grantedFile = await createCollection({ user: users.owner, datasetId, name: 'granted' });
    await createCollection({ user: users.owner, datasetId, name: 'hidden' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await grantCollectionRead({
      teamId,
      collectionId: String(grantedFile._id),
      tmbId: String(users.manager.tmbId)
    });

    // 团队管理员（hasManagePer）没有 collection 级旁路：只能召回被显式授权的文件。
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.manager.tmbId)
      })
    ).resolves.toEqual([String(grantedFile._id)]);
  });

  it('keeps strict filtering (returns []) when only unparseable collection rows exist', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await connectionMongo.connection.db!.collection('dataset_collections').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(String(users.owner.tmbId)),
      datasetId: new Types.ObjectId(datasetId),
      parentId: null,
      type: 'corrupted_invalid_type',
      name: 'Corrupted Only Row'
    });

    // 候选集读取不完整（skippedCount > 0）时绝不短路返回 undefined，必须保留严过滤（[]）
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.members[0].tmbId)
      })
    ).resolves.toEqual([]);
  });

  it('keeps strict filtering when valid readable collections coexist with unparseable rows', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    const validFile = await createCollection({ user: users.owner, datasetId, name: 'valid-file' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await grantCollectionRead({
      teamId,
      collectionId: String(validFile._id),
      tmbId: String(users.members[0].tmbId)
    });

    await connectionMongo.connection.db!.collection('dataset_collections').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(String(users.owner.tmbId)),
      datasetId: new Types.ObjectId(datasetId),
      parentId: null,
      type: 'corrupted_invalid_type',
      name: 'Corrupted Coexisting Row'
    });

    // 即使已读出的合法行全部可读，因 skippedCount > 0 仍不得短路为 undefined，只返回已确认可读集合 ID
    await expect(
      resolveReadableCollectionIds({
        teamId,
        datasetIds: [datasetId],
        tmbId: String(users.members[0].tmbId)
      })
    ).resolves.toEqual([String(validFile._id)]);
  });

  it('does not bypass collection permission filtering when datasetId is uppercase 24-hex', async () => {
    const users = await getFakeUsers(2);
    const teamId = String(users.owner.teamId);
    const dataset = await createDataset({ user: users.owner });
    const datasetId = String(dataset._id);
    const readableFile = await createCollection({ user: users.owner, datasetId, name: 'readable' });
    await createCollection({ user: users.owner, datasetId, name: 'hidden' });

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    await grantCollectionRead({
      teamId,
      collectionId: String(readableFile._id),
      tmbId: String(users.members[0].tmbId)
    });

    await expect(
      resolveReadableCollectionIds({
        teamId: teamId.toUpperCase(),
        datasetIds: [datasetId.toUpperCase()],
        tmbId: String(users.members[0].tmbId).toUpperCase()
      })
    ).resolves.toEqual([String(readableFile._id)]);

    await expect(
      getReadableCollectionIds({
        collections: [
          {
            _id: String(readableFile._id).toUpperCase(),
            tmbId: String(readableFile.tmbId),
            parentId: readableFile.parentId,
            inheritPermission: readableFile.inheritPermission,
            type: readableFile.type,
            datasetId: datasetId.toUpperCase()
          }
        ],
        teamId: teamId.toUpperCase(),
        tmbId: String(users.members[0].tmbId).toUpperCase(),
        groupIds: [],
        orgIds: [],
        datasetPermission: ReadRoleVal,
        collectionPermissionEnabled: true
      })
    ).resolves.toEqual([String(readableFile._id)]);
  });
});
