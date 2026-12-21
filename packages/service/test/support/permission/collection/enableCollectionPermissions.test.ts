import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  ManageRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { datasetResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/service';
import { datasetCollectionResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/collection/service';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  createCollectionPermission,
  moveCollectionPermission
} from '@fastgpt/service/support/permission/collection/controller';
import {
  countResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import {
  analyzeCollectionTree,
  beginPermissionSwitch,
  runPermissionSwitch,
  recoverPermissionSwitches,
  disableDatasetCollectionPermissions,
  enableDatasetCollectionPermissions
} from '@fastgpt/service/support/permission/collection/enable';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getFakeUsers } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { describe, expect, it, vi } from 'vitest';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { createCollections } from '@fastgpt/service/core/dataset/collection/controller';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { assertCollectionPermissionEditable } from '@fastgpt/service/support/permission/collection/datasetSwitch';

const toPermissionMap = (collaborators: { tmbId?: string; permission: number }[]) =>
  new Map(collaborators.map((collaborator) => [collaborator.tmbId, collaborator.permission]));

type User = parseHeaderCertRet;

const createDataset = async ({ user }: { user: User }) =>
  runInTransaction(async (tx) => {
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        type: DatasetTypeEnum.dataset,
        name: 'test-dataset'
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
  type = DatasetCollectionTypeEnum.file,
  parentId,
  inheritPermission = true
}: {
  user: User;
  datasetId: string;
  name: string;
  type?: DatasetCollectionTypeEnum;
  parentId?: string;
  inheritPermission?: boolean;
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
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          ...(parentId ? { parentId } : {}),
          inheritPermission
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

const setDatasetCollaborators = async ({
  user,
  datasetId,
  collaborators
}: {
  user: User;
  datasetId: string;
  collaborators: { tmbId: string; permission: number }[];
}) => {
  await runInTransaction(async (tx) => {
    await resourcePermissionService.updateResourceCollaborators({
      resource: { _id: datasetId, type: DatasetTypeEnum.dataset, teamId: String(user.teamId) },
      resourceTreeAdapter: datasetResourceTreePermissionAdapter,
      resourceType: PerResourceTypeEnum.dataset,
      oldCollaborators: await getResourceOwnedClbs({
        teamId: String(user.teamId),
        resourceId: datasetId,
        resourceType: PerResourceTypeEnum.dataset,
        tx
      }),
      newCollaborators: collaborators,
      tx
    });
  });
};

const collectionClbs = (teamId: string, collectionId: string) =>
  getResourceOwnedClbs({
    teamId,
    resourceId: collectionId,
    resourceType: PerResourceTypeEnum.collection
  });

/** 读取 dataset 的 collection 级权限开关。 */
const datasetSwitchState = async (datasetId: string) =>
  (await injectRepo(DatasetRepoToken).findById({ id: datasetId }))?.collectionPermissionEnabled;

/** 统计一组 collection 的 ACL 行数，用于校验幂等（不产生重复行 / 关闭后无残留）。 */
const countCollectionAclRows = (teamId: string, collectionIds: string[]) =>
  countResourcePermissionDocs({
    resourceType: PerResourceTypeEnum.collection,
    teamId,
    resourceId: { $in: collectionIds }
  });

describe.sequential('analyzeCollectionTree', () => {
  it('flags an orphan whose parent does not exist or is not a folder', () => {
    const collections = [
      {
        _id: 'a',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.file
      },
      {
        _id: 'b',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.file,
        parentId: 'a'
      },
      {
        _id: 'c',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.folder,
        parentId: 'nonexistent'
      },
      {
        _id: 'd',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.file,
        parentId: 'a'
      }
    ];
    // parent 'a' is a file (not a folder): b/d are orphans; 'c' points to a missing parent
    expect(analyzeCollectionTree(collections)).toEqual({ orphans: ['b', 'c', 'd'], cycles: [] });
  });

  it('flags folder cycles via Kahn topological sorting', () => {
    const collections = [
      {
        _id: 'a',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.folder,
        parentId: 'b'
      },
      {
        _id: 'b',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.folder,
        parentId: 'a'
      },
      {
        _id: 'c',
        tmbId: 't',
        teamId: 'team',
        datasetId: 'ds',
        type: DatasetCollectionTypeEnum.folder
      }
    ];
    expect(analyzeCollectionTree(collections)).toEqual({ orphans: [], cycles: ['a', 'b'] });
  });
});

describe.sequential('enableDatasetCollectionPermissions', () => {
  it('materializes owner + dataset ACL onto root collections, propagates subtrees and enables the switch', async () => {
    const users = await getFakeUsers(2);
    const dataset = await createDataset({ user: users.owner });
    await setDatasetCollaborators({
      user: users.owner,
      datasetId: String(dataset._id),
      collaborators: [
        { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
      ]
    });
    const rootFile = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'root-file'
    });
    const rootFolder = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'root-folder',
      type: DatasetCollectionTypeEnum.folder
    });
    const child = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'child',
      parentId: String(rootFolder._id)
    });

    const result = await enableDatasetCollectionPermissions({
      teamId: String(users.owner.teamId),
      datasetId: String(dataset._id)
    });
    expect(result).toEqual({ collectionCount: 3 });

    const collectionIds = [String(rootFile._id), String(rootFolder._id), String(child._id)];
    const expectedMap = new Map([
      [String(users.owner.tmbId), OwnerRoleVal],
      [String(users.members[0].tmbId), ReadRoleVal]
    ]);
    for (const collectionId of collectionIds) {
      await expect(
        collectionClbs(String(users.owner.teamId), collectionId).then(toPermissionMap)
      ).resolves.toEqual(expectedMap);
    }
    // 物化成功后才置位开关
    expect(await datasetSwitchState(String(dataset._id))).toBe(true);

    // 幂等：重复启用结果一致，且不产生重复 ACL 行（每 collection = owner + dataset reader）
    const rerun = await enableDatasetCollectionPermissions({
      teamId: String(users.owner.teamId),
      datasetId: String(dataset._id)
    });
    expect(rerun).toEqual({ collectionCount: 3 });
    for (const collectionId of collectionIds) {
      await expect(
        collectionClbs(String(users.owner.teamId), collectionId).then(toPermissionMap)
      ).resolves.toEqual(expectedMap);
    }
    expect(await countCollectionAclRows(String(users.owner.teamId), collectionIds)).toBe(6);
    expect(await datasetSwitchState(String(dataset._id))).toBe(true);
  });

  it('keeps ACLs of inheriting descendants under an independent folder when re-enabled', async () => {
    const users = await getFakeUsers(2);
    const dataset = await createDataset({ user: users.owner });
    const teamId = String(users.owner.teamId);
    const datasetId = String(dataset._id);
    const ownerTmbId = String(users.owner.tmbId);
    const memberTmbId = String(users.members[0].tmbId);

    await enableDatasetCollectionPermissions({ teamId, datasetId });

    // 启用态下的正常操作：根目录文件夹改为独立权限并授权
    const independentFolder = await createCollection({
      user: users.owner,
      datasetId,
      name: 'independent-folder',
      type: DatasetCollectionTypeEnum.folder,
      inheritPermission: false
    });
    const independentFolderId = String(independentFolder._id);
    await runInTransaction(async (tx) => {
      await resourcePermissionService.updateResourceCollaborators({
        resource: {
          _id: independentFolderId,
          type: independentFolder.type,
          teamId,
          parentId: null,
          inheritPermission: false
        },
        resourceTreeAdapter: datasetCollectionResourceTreePermissionAdapter,
        resourceType: PerResourceTypeEnum.collection,
        oldCollaborators: await collectionClbs(teamId, independentFolderId),
        newCollaborators: [
          { tmbId: ownerTmbId, permission: OwnerRoleVal },
          { tmbId: memberTmbId, permission: ManageRoleVal }
        ],
        tx
      });
    });

    const childFolder = await createCollection({
      user: users.owner,
      datasetId,
      name: 'child-folder',
      type: DatasetCollectionTypeEnum.folder,
      parentId: independentFolderId
    });
    const childFile = await createCollection({
      user: users.owner,
      datasetId,
      name: 'child-file',
      parentId: String(childFolder._id)
    });
    const descendantIds = [String(childFolder._id), String(childFile._id)];
    const expectedMap = new Map([
      [ownerTmbId, OwnerRoleVal],
      [memberTmbId, ManageRoleVal]
    ]);
    for (const collectionId of descendantIds) {
      await expect(collectionClbs(teamId, collectionId).then(toPermissionMap)).resolves.toEqual(
        expectedMap
      );
    }

    // 二次启用是 no-op：不能删掉独立节点子树已物化的继承快照
    const rerun = await enableDatasetCollectionPermissions({ teamId, datasetId });
    expect(rerun).toEqual({ collectionCount: 3 });
    for (const collectionId of descendantIds) {
      await expect(collectionClbs(teamId, collectionId).then(toPermissionMap)).resolves.toEqual(
        expectedMap
      );
    }
  });

  it('removes stale ACL records before rebuilding an inheriting collection', async () => {
    const users = await getFakeUsers(2);
    const dataset = await createDataset({ user: users.owner });
    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(users.owner.teamId),
          tmbId: String(users.owner.tmbId),
          datasetId: String(dataset._id),
          type: DatasetCollectionTypeEnum.file,
          name: 'legacy-with-stale-acl',
          nameSortKey: buildDatasetCollectionNameSortKey('legacy-with-stale-acl')
        }
      ]
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.collection,
      teamId: users.owner.teamId,
      resourceId: String(collection._id),
      tmbId: users.members[0].tmbId,
      permission: ReadRoleVal
    });

    await enableDatasetCollectionPermissions({
      teamId: String(users.owner.teamId),
      datasetId: String(dataset._id)
    });

    // 旧 ACL 不参与快照重建：结果 = owner + dataset 派生快照
    await expect(
      collectionClbs(String(users.owner.teamId), String(collection._id)).then(toPermissionMap)
    ).resolves.toEqual(new Map([[String(users.owner.tmbId), OwnerRoleVal]]));
    expect(await datasetSwitchState(String(dataset._id))).toBe(true);
  });

  it('preserves an existing independent collection and ensures its owner ACL row exists', async () => {
    const users = await getFakeUsers(2);
    const dataset = await createDataset({ user: users.owner });
    // 防御性场景：存量数据可能残留独立态 collection（关闭态写路径不会再产生）。
    // 直接建库绕过 createCollectionPermission，模拟「独立态有自定义 ACL 但缺 owner 行」。
    const [independent] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(users.owner.teamId),
          tmbId: String(users.owner.tmbId),
          datasetId: String(dataset._id),
          type: DatasetCollectionTypeEnum.file,
          name: 'independent-without-owner-acl',
          nameSortKey: buildDatasetCollectionNameSortKey('independent-without-owner-acl'),
          inheritPermission: false
        }
      ]
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.collection,
      teamId: users.owner.teamId,
      resourceId: String(independent._id),
      tmbId: users.members[0].tmbId,
      permission: ReadRoleVal
    });

    await enableDatasetCollectionPermissions({
      teamId: String(users.owner.teamId),
      datasetId: String(dataset._id)
    });

    // 独立态保持独立、自定义 ACL 不被清除，owner 行由启用补齐
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: independent._id })
    ).resolves.toMatchObject({
      inheritPermission: false
    });
    await expect(
      collectionClbs(String(users.owner.teamId), String(independent._id)).then(toPermissionMap)
    ).resolves.toEqual(
      new Map([
        [String(users.owner.tmbId), OwnerRoleVal],
        [String(users.members[0].tmbId), ReadRoleVal]
      ])
    );
    expect(await datasetSwitchState(String(dataset._id))).toBe(true);
  });

  it('rejects an orphan parentId instead of silently degrading', async () => {
    const users = await getFakeUsers(1);
    const dataset = await createDataset({ user: users.owner });
    const collection = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'orphan'
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(collection._id) },
        { $set: { parentId: new Types.ObjectId() } }
      );

    await expect(
      enableDatasetCollectionPermissions({
        teamId: String(users.owner.teamId),
        datasetId: String(dataset._id)
      })
    ).rejects.toThrow(/orphan/);
    // 校验失败时零写入：开关保持关闭态
    expect(await datasetSwitchState(String(dataset._id))).toBe(false);
  });

  it('rejects a folder cycle instead of silently degrading', async () => {
    const users = await getFakeUsers(1);
    const dataset = await createDataset({ user: users.owner });
    const folderA = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'folder-a',
      type: DatasetCollectionTypeEnum.folder
    });
    const folderB = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'folder-b',
      type: DatasetCollectionTypeEnum.folder
    });
    const rawCollections = connectionMongo.connection.db!.collection('dataset_collections');
    await rawCollections.updateMany(
      { _id: { $in: [new Types.ObjectId(folderA._id), new Types.ObjectId(folderB._id)] } },
      { $set: { parentId: null } }
    );
    await rawCollections.updateOne(
      { _id: new Types.ObjectId(folderA._id) },
      { $set: { parentId: new Types.ObjectId(folderB._id) } }
    );
    await rawCollections.updateOne(
      { _id: new Types.ObjectId(folderB._id) },
      { $set: { parentId: new Types.ObjectId(folderA._id) } }
    );

    await expect(
      enableDatasetCollectionPermissions({
        teamId: String(users.owner.teamId),
        datasetId: String(dataset._id)
      })
    ).rejects.toThrow(/cycle/);
    expect(await datasetSwitchState(String(dataset._id))).toBe(false);
  });

  it('rejects materializing permissions when unparseable collection rows exist (fail-closed)', async () => {
    const users = await getFakeUsers(1);
    const dataset = await createDataset({ user: users.owner });
    await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'healthy'
    });
    await connectionMongo.connection.db!.collection('dataset_collections').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(String(users.owner.teamId)),
      tmbId: new Types.ObjectId(String(users.owner.tmbId)),
      datasetId: new Types.ObjectId(String(dataset._id)),
      parentId: null,
      type: 'corrupted_invalid_type',
      name: 'Corrupted Collection'
    });

    await expect(
      enableDatasetCollectionPermissions({
        teamId: String(users.owner.teamId),
        datasetId: String(dataset._id)
      })
    ).rejects.toThrow(/failed validation/);
    expect(await datasetSwitchState(String(dataset._id))).toBe(false);
  });
});

describe.sequential('disableDatasetCollectionPermissions', () => {
  it('clears collection ACL rows, resets every collection to inheriting and makes the switch reversible', async () => {
    const users = await getFakeUsers(3);
    const dataset = await createDataset({ user: users.owner });
    await setDatasetCollaborators({
      user: users.owner,
      datasetId: String(dataset._id),
      collaborators: [
        { tmbId: String(users.owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(users.members[0].tmbId), permission: ReadRoleVal }
      ]
    });
    const rootFolder = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'root-folder',
      type: DatasetCollectionTypeEnum.folder
    });
    const child = await createCollection({
      user: users.owner,
      datasetId: String(dataset._id),
      name: 'child',
      parentId: String(rootFolder._id)
    });
    // 独立态 collection：关闭必须把全部 collection（含独立态）清理回继承态
    const [independent] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(users.owner.teamId),
          tmbId: String(users.owner.tmbId),
          datasetId: String(dataset._id),
          type: DatasetCollectionTypeEnum.file,
          name: 'independent',
          nameSortKey: buildDatasetCollectionNameSortKey('independent'),
          inheritPermission: false
        }
      ]
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.collection,
      teamId: users.owner.teamId,
      resourceId: String(independent._id),
      tmbId: users.members[1].tmbId,
      permission: ReadRoleVal
    });

    const teamId = String(users.owner.teamId);
    const datasetId = String(dataset._id);
    const collectionIds = [String(rootFolder._id), String(child._id), String(independent._id)];

    await enableDatasetCollectionPermissions({ teamId, datasetId });
    expect(await datasetSwitchState(datasetId)).toBe(true);
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: independent._id })
    ).resolves.toMatchObject({
      inheritPermission: false
    });

    const result = await disableDatasetCollectionPermissions({ teamId, datasetId });
    expect(result).toEqual({ collectionCount: 3 });
    // 关闭态无残留：全部 collection ACL 行被清除
    await expect(countCollectionAclRows(teamId, collectionIds)).resolves.toBe(0);
    for (const collectionId of collectionIds) {
      await expect(
        injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })
      ).resolves.toMatchObject({
        inheritPermission: true
      });
    }
    expect(await datasetSwitchState(datasetId)).toBe(false);

    // 重复关闭是 no-op
    const rerun = await disableDatasetCollectionPermissions({ teamId, datasetId });
    expect(rerun).toEqual({ collectionCount: 3 });
    await expect(countCollectionAclRows(teamId, collectionIds)).resolves.toBe(0);
    expect(await datasetSwitchState(datasetId)).toBe(false);

    // 重新启用等价于首次启用：按 dataset 有效 clbs 重建全部快照
    await enableDatasetCollectionPermissions({ teamId, datasetId });
    const expectedMap = new Map([
      [String(users.owner.tmbId), OwnerRoleVal],
      [String(users.members[0].tmbId), ReadRoleVal]
    ]);
    for (const collectionId of collectionIds) {
      await expect(collectionClbs(teamId, collectionId).then(toPermissionMap)).resolves.toEqual(
        expectedMap
      );
    }
    expect(await datasetSwitchState(datasetId)).toBe(true);
  });
});

describe.sequential('文档权限切换的中断恢复', () => {
  const ageTask = async (datasetId: string) => {
    await connectionMongo.connection
      .collection('datasets')
      .updateOne(
        { _id: new Types.ObjectId(datasetId) },
        { $set: { 'collectionPermissionTask.updatedAt': new Date(0) } }
      );
  };
  it('切换只锁定本库写入，重试不覆盖进度，续跑跳过已删除文件并解除锁', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ user: owner });
    const scope = { teamId: String(owner.teamId), datasetId: dataset._id };
    const item = {
      ...scope,
      tmbId: String(owner.tmbId),
      type: DatasetCollectionTypeEnum.file,
      name: 'file'
    };
    const files = await createCollections({
      collections: Array.from({ length: 501 }, (_, i) => ({ ...item, name: String(i) }))
    });
    const ids = files.map((file) => file._id).sort();
    const { task, items } = await runInTransaction((tx) =>
      beginPermissionSwitch(scope, { enable: true, tx })
    );
    if (!task) throw new Error('expected task');
    const busy = DatasetErrEnum.collectionPermissionBusy;
    await expect(createCollections({ collections: [item] })).rejects.toBe(busy);
    await expect(
      runInTransaction((tx) =>
        moveCollectionPermission({ collection: files[0], targetParentId: null, tx })
      )
    ).rejects.toBe(busy);
    await expect(
      runInTransaction((tx) => assertCollectionPermissionEditable({ ...scope, tx }))
    ).rejects.toBe(busy);
    await expect(disableDatasetCollectionPermissions(scope)).rejects.toBe(busy);
    await expect(enableDatasetCollectionPermissions(scope)).rejects.toBe(busy);
    const other = await createDataset({ user: owner });
    await expect(
      createCollections({ collections: [{ ...item, datasetId: other._id }] })
    ).resolves.toHaveLength(1);
    // 两批清旧，进入写入阶段，第一批 500 篇成功后中断。
    let calls = 0;
    await expect(
      runPermissionSwitch(scope, {
        task,
        items,
        assertValid: () => {
          if (++calls === 5) throw new Error('stopped');
        }
      })
    ).rejects.toThrow('stopped');
    expect(await datasetSwitchState(scope.datasetId)).toBe(false);
    expect(await countCollectionAclRows(scope.teamId, ids)).toBe(500);
    // 旧执行者尝试重做清理，断点冲突时本批删除也必须回滚。
    await expect(runPermissionSwitch(scope, { task, items })).rejects.toBe(busy);
    expect(await countCollectionAclRows(scope.teamId, ids)).toBe(500);
    await runInTransaction((tx) =>
      injectRepo(DatasetCollectionRepoToken).markForDeletion({
        ...scope,
        collectionIds: [ids[500]],
        tx
      })
    );
    const sync = vi.fn();
    await recoverPermissionSwitches(() => {}, sync);
    expect(await datasetSwitchState(scope.datasetId)).toBe(false);
    await ageTask(scope.datasetId);
    await recoverPermissionSwitches(() => {}, sync);
    expect(await datasetSwitchState(scope.datasetId)).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    expect(await countCollectionAclRows(scope.teamId, ids)).toBe(500);
    expect(await collectionClbs(scope.teamId, ids[500])).toEqual([]);
    await expect(createCollections({ collections: [item] })).resolves.toHaveLength(1);
  });
  it('同一篇文档的授权跨批次写入和清理，关闭立即生效，中断后两种方向都能继续', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ user: owner });
    const scope = { teamId: String(owner.teamId), datasetId: dataset._id };
    const file = await createCollection({ user: owner, datasetId: dataset._id, name: 'many' });
    await injectRepo(ResourcePermissionRepoToken).upsertResourceCollaborators({
      teamId: scope.teamId,
      resourceType: PerResourceTypeEnum.dataset,
      entries: Array.from({ length: 1002 }, () => ({
        resourceId: scope.datasetId,
        collaborator: { tmbId: String(new Types.ObjectId()) },
        permission: ReadRoleVal
      }))
    });
    for (const enable of [true, false]) {
      const { task, items } = await runInTransaction((tx) =>
        beginPermissionSwitch(scope, { enable, tx, actorTmbId: String(owner.tmbId) })
      );
      if (!task) throw new Error('expected task');
      expect(await datasetSwitchState(dataset._id)).toBe(false);
      let calls = 0;
      await expect(
        runPermissionSwitch(scope, {
          task,
          items,
          assertValid: () => {
            if (++calls === (enable ? 4 : 2)) throw new Error('interrupted');
          }
        })
      ).rejects.toThrow('interrupted');
      const count = () => countCollectionAclRows(scope.teamId, [file._id]);
      expect(await count()).toBe(enable ? 1000 : 3);
      const audit = () =>
        findTeamAuditDocs(
          { teamId: scope.teamId, tmbId: String(owner.tmbId) },
          { sort: { _id: 1 } }
        );
      expect(await audit()).toHaveLength(enable ? 0 : 2);
      await ageTask(dataset._id);
      await recoverPermissionSwitches(() => {}, vi.fn());
      expect(await datasetSwitchState(dataset._id)).toBe(enable);
      expect(await count()).toBe(enable ? 1003 : 0);
      const toggle = 'account_team:dataset_config_item_collectionPermissionEnabled';
      expect((await audit()).map((log) => log.metadata?.changeItem)).toEqual(
        enable
          ? [toggle]
          : [toggle, toggle, 'account_team:dataset_config_item_collectionPermissionCleanup']
      );
      expect(
        (await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.collectionPermissionTask
      ).toBeUndefined();
    }
  });
  it('已写入的授权在中断期间被撤销，恢复时重新计算后再发布', async () => {
    const { owner, members } = await getFakeUsers(1);
    const dataset = await createDataset({ user: owner });
    const scope = { teamId: String(owner.teamId), datasetId: dataset._id };
    const file = await createCollection({ user: owner, datasetId: dataset._id, name: 'changed' });
    const reader = String(members[0].tmbId);
    const acl = injectRepo(ResourcePermissionRepoToken);
    const source = { teamId: scope.teamId, resourceType: PerResourceTypeEnum.dataset };
    await acl.upsertResourceCollaborators({
      ...source,
      entries: [
        { resourceId: dataset._id, collaborator: { tmbId: reader }, permission: ReadRoleVal }
      ]
    });
    const { task, items } = await runInTransaction((tx) =>
      beginPermissionSwitch(scope, { enable: true, tx })
    );
    if (!task) throw new Error('expected task');
    let calls = 0;
    await expect(
      runPermissionSwitch(scope, {
        task,
        items,
        assertValid: () => {
          if (++calls === 4) throw new Error('before publish');
        }
      })
    ).rejects.toThrow('before publish');
    const current = async () => toPermissionMap(await collectionClbs(scope.teamId, file._id));
    expect((await current()).get(reader)).toBe(ReadRoleVal);
    // 模拟成员离职直接清理上级授权，绕过前台的协作者编辑入口。
    await acl.deleteCollaborator({
      ...source,
      resourceIds: [dataset._id],
      collaborator: { tmbId: reader }
    });
    await ageTask(dataset._id);
    await recoverPermissionSwitches(() => {}, vi.fn());
    expect(await datasetSwitchState(dataset._id)).toBe(true);
    expect(await current()).toEqual(new Map([[String(owner.tmbId), OwnerRoleVal]]));
  });

  it('脱离原请求完成外部托管配置，完成后只补投一次同步', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDataset({ user: owner });
    const scope = { teamId: String(owner.teamId), datasetId: dataset._id };
    const patch = {
      apiServer: { baseUrl: 'https://example.com', authorization: 'private-key' },
      permissionSync: true
    };
    await runInTransaction((tx) =>
      beginPermissionSwitch(scope, {
        enable: true,
        tx,
        actorTmbId: String(owner.tmbId),
        managed: { patch }
      })
    );
    const read = () => injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect((await read())?.collectionPermissionTask).toEqual({ enable: true });
    expect((await read())?.apiDatasetServer).toBeUndefined();
    await ageTask(dataset._id);
    const sync = vi.fn();
    await recoverPermissionSwitches(() => {}, sync);
    await recoverPermissionSwitches(() => {}, sync);
    expect(await read()).toMatchObject({
      collectionPermissionEnabled: true,
      apiDatasetServer: patch
    });
    expect(sync).toHaveBeenCalledExactlyOnceWith({ datasetId: scope.datasetId });
    const logs = await findTeamAuditDocs({ teamId: scope.teamId, tmbId: String(owner.tmbId) });
    expect(logs.map((log) => log.metadata?.changeItem).sort()).toEqual([
      'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization',
      'account_team:dataset_config_item_apiDatasetServer · apiServer.baseUrl',
      'account_team:dataset_config_item_apiDatasetServer · permissionSync',
      'account_team:dataset_config_item_collectionPermissionEnabled'
    ]);
    expect(JSON.stringify(logs)).not.toContain('private-key');
  });
});
