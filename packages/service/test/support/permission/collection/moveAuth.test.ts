import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  ManageRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  authDatasetCollectionMove,
  authDatasetCollectionMoves
} from '@fastgpt/service/support/permission/collection/moveAuth';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { getFakeUsers } from '@test/datas/users';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  deleteResourcePermissionDocs,
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';

/** 真实资源/ACL，只复用全局身份替身；便于比较批量与单条入口的权限语义和实际查询规模。 */
const fixture = async (enabled = true) => {
  const users = await getFakeUsers(1);
  const actor = users.members[0];
  const teamId = String(actor.teamId);
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId,
      tmbId: String(users.owner.tmbId),
      name: 'move-auth',
      type: DatasetTypeEnum.dataset,
      collectionPermissionEnabled: enabled
    }
  });
  const datasetId = String(dataset._id);
  const grant = async (
    resourceId: string | null,
    permission: number,
    resourceType = PerResourceTypeEnum.collection
  ) => {
    await deleteResourcePermissionDocs({
      teamId,
      resourceType,
      resourceId,
      tmbId: actor.tmbId
    });
    await insertResourcePermissionDoc({
      teamId,
      resourceType,
      resourceId,
      tmbId: actor.tmbId,
      permission
    });
  };
  await grant(datasetId, WriteRoleVal, PerResourceTypeEnum.dataset);
  const [source, target] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        datasetId,
        tmbId: String(users.owner.tmbId),
        name: 'source',
        nameSortKey: buildDatasetCollectionNameSortKey('source'),
        type: DatasetCollectionTypeEnum.folder
      },
      {
        teamId,
        datasetId,
        tmbId: String(users.owner.tmbId),
        name: 'target',
        nameSortKey: buildDatasetCollectionNameSortKey('target'),
        type: DatasetCollectionTypeEnum.folder
      }
    ]
  });
  const [file] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        datasetId,
        tmbId: String(users.owner.tmbId),
        name: 'file',
        nameSortKey: buildDatasetCollectionNameSortKey('file'),
        type: DatasetCollectionTypeEnum.apiFile,
        parentId: source._id
      }
    ]
  });
  for (const parent of [source, target]) await grant(String(parent._id), ManageRoleVal);
  await grant(String(file._id), ReadRoleVal);
  const auth = { req: { auth: actor } as any, authToken: true, authApiKey: true };
  const move = { collectionId: String(file._id), targetParentId: String(target._id) };
  return { auth, move, actor, owner: users.owner, teamId, datasetId, file, source, target, grant };
};

afterEach(() => {
  setDisableApiDatasetSuperAdmin(false);
  vi.restoreAllMocks();
});

describe('authDatasetCollectionMoves', () => {
  it('2001 次移动只解析一次身份，父级与 ACL 按唯一 ID 分批，单条返回完整源节点', async () => {
    const { auth, move, teamId, datasetId, source, target, owner, actor } = await fixture();
    const files = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: Array.from({ length: 2001 }, (_, i) => {
        const name = `file-${i}`;
        return {
          teamId,
          datasetId,
          tmbId: String(owner.tmbId),
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          type: DatasetCollectionTypeEnum.apiFile,
          parentId: source._id
        };
      })
    });
    await insertResourcePermissionDocs(
      files.map((file) => ({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: String(file._id),
        tmbId: actor.tmbId,
        permission: ReadRoleVal
      }))
    );
    const datasetCollectionModel =
      connectionMongo.models['dataset_collections'] ??
      connectionMongo.connection.models['dataset_collections'];
    if (!datasetCollectionModel) {
      throw new Error('Expected dataset_collections model to be registered');
    }
    const finds = vi.spyOn(datasetCollectionModel, 'find');
    const resourcePermissionModel = connectionMongo.connection.models['resource_permissions'];
    if (!resourcePermissionModel) {
      throw new Error('Expected resource_permissions model to be registered');
    }
    const aclReads = vi.spyOn(resourcePermissionModel, 'find');
    vi.mocked(parseHeaderCert).mockClear();
    await authDatasetCollectionMoves({
      ...auth,
      datasetId,
      moves: files.map((file) => ({
        collectionId: String(file._id),
        targetParentId: String(target._id)
      }))
    });
    expect(parseHeaderCert).toHaveBeenCalledTimes(1);
    const getInBatchIds = (query: unknown, field: '_id' | 'resourceId'): unknown[] => {
      if (typeof query !== 'object' || query === null || !(field in query)) {
        throw new Error(`Expected query with ${field} filter`);
      }
      const idFilter = Reflect.get(query, field);
      if (idFilter instanceof Types.ObjectId || typeof idFilter === 'string') {
        return [idFilter];
      }
      if (
        typeof idFilter !== 'object' ||
        idFilter === null ||
        !('$in' in idFilter) ||
        !Array.isArray(idFilter.$in)
      ) {
        throw new Error(`Expected ${field}.$in array`);
      }
      return idFilter.$in;
    };
    const isCollectionAclQuery = (query: unknown): boolean =>
      typeof query === 'object' &&
      query !== null &&
      Reflect.get(query, 'resourceType') === PerResourceTypeEnum.collection;
    expect(
      finds.mock.calls.map((args) => getInBatchIds((args as readonly unknown[])[0], '_id').length)
    ).toEqual([1000, 1000, 1, 2]);
    const collectionAclCalls = aclReads.mock.calls
      .map((args) => (args as readonly unknown[])[0])
      .filter(isCollectionAclQuery);
    expect(collectionAclCalls.map((query) => getInBatchIds(query, 'resourceId').length)).toEqual([
      1000, 1000, 3
    ]);
    const allAclIds = collectionAclCalls.flatMap((query) =>
      getInBatchIds(query, 'resourceId').map(String)
    );
    expect(new Set(allAclIds).size).toBe(allAclIds.length);
    finds.mockRestore();
    aclReads.mockRestore();
    const single = await authDatasetCollectionMove({ ...auth, ...move });
    expect(single.collection.name).toBe('file');
    expect(single.collection.dataset.name).toBe('move-auth');
    expect(single.tmbId).toBe(actor.tmbId);
  });
  it.each(['object', 'uppercase'])('批量和单条鉴权归一 %s ID，并返回完整源记录', async (form) => {
    const { auth, file, target } = await fixture();
    const normalize = (id: unknown) =>
      form === 'object' ? new Types.ObjectId(String(id)) : String(id).toUpperCase();
    const move = { collectionId: normalize(file._id), targetParentId: normalize(target._id) };
    const batch: Awaited<ReturnType<typeof authDatasetCollectionMoves>> = await Reflect.apply(
      authDatasetCollectionMoves,
      undefined,
      [{ ...auth, moves: [move] }]
    );
    expect(batch.collections.get(String(file._id))?.name).toBe('file');
    const single: Awaited<ReturnType<typeof authDatasetCollectionMove>> = await Reflect.apply(
      authDatasetCollectionMove,
      undefined,
      [{ ...auth, ...move }]
    );
    expect(String(single.collection._id)).toBe(String(file._id));
    expect(single.collection.dataset.name).toBe('move-auth');
  });
  it.each(['source', 'target'] as const)(
    '父目录 %s 只有 write 时批量和单条都拒绝',
    async (side) => {
      const context = await fixture();
      await context.grant(String(context[side]._id), WriteRoleVal);
      await expect(
        authDatasetCollectionMoves({ ...context.auth, moves: [context.move] })
      ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
      await expect(authDatasetCollectionMove({ ...context.auth, ...context.move })).rejects.toBe(
        DatasetErrEnum.unAuthDatasetCollection
      );
    }
  );
  it('显式移到原父级仍要求 manage，元数据 write 与创建父级 write 可合并', async () => {
    const { auth, move, source, file, datasetId, grant } = await fixture();
    await grant(String(source._id), WriteRoleVal);
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        moves: [{ ...move, targetParentId: String(source._id) }]
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
    await grant(String(file._id), WriteRoleVal);
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        datasetId,
        moves: [],
        creationParentIds: [String(source._id)],
        collectionChecks: [{ collectionId: String(file._id), per: WriteRoleVal }]
      })
    ).resolves.toBeDefined();
  });
  it('Collection owner 仍受知识库 read 门槛约束', async () => {
    const { auth, move, file, actor, datasetId, grant } = await fixture();
    await injectRepo(DatasetCollectionRepoToken).transferOwnerById({
      id: file._id,
      toTmbId: String(actor.tmbId)
    });
    await grant(datasetId, 0, PerResourceTypeEnum.dataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDataset
    );
  });
  it('知识库继承父目录 ACL，关闭集合权限时沿用知识库 role，owner 正确降级', async () => {
    const { auth, move, datasetId, actor, teamId, owner, grant } = await fixture(false);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const parent = await datasetRepo.create({
      data: {
        teamId,
        tmbId: String(owner.tmbId),
        type: DatasetTypeEnum.folder,
        name: 'parent'
      }
    });
    await datasetRepo.moveById({
      id: datasetId,
      parentId: parent._id,
      inheritPermission: true
    });
    await grant(datasetId, 0, PerResourceTypeEnum.dataset);
    await grant(String(parent._id), ManageRoleVal, PerResourceTypeEnum.dataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).resolves.toBeDefined();
    await datasetRepo.transferOwnerById({
      id: datasetId,
      newOwnerTmbId: String(actor.tmbId)
    });
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).resolves.toBeDefined();
  });
  it('关闭态仍允许集合 owner 写入，其余成员只有 read 无法移动', async () => {
    const { auth, move, datasetId, actor, file, grant } = await fixture(false);
    await grant(datasetId, ReadRoleVal, PerResourceTypeEnum.dataset);
    await injectRepo(DatasetCollectionRepoToken).transferOwnerById({
      id: file._id,
      toTmbId: String(actor.tmbId)
    });
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        datasetId,
        moves: [],
        collectionChecks: [{ collectionId: String(file._id), per: WriteRoleVal }]
      })
    ).resolves.toBeDefined();
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
  });
  it('启用态集合 owner 无需读取自己的 ACL，新建目录目标沿用创建授权', async () => {
    const { auth, move, actor, file, source, datasetId } = await fixture();
    await injectRepo(DatasetCollectionRepoToken).transferOwnerById({
      id: file._id,
      toTmbId: String(actor.tmbId)
    });
    await deleteResourcePermissionDocs({ resourceId: String(file._id) });
    const plannedId = String(new Types.ObjectId());
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        datasetId,
        moves: [{ ...move, targetParentId: plannedId }],
        newFolderIds: new Set([plannedId]),
        creationParentIds: [String(source._id)]
      })
    ).resolves.toBeDefined();
  });
  it('托管模式下创建者身份不能旁路 collection ACL', async () => {
    const { auth, move, datasetId, actor, file, source, target, grant } = await fixture();
    await injectRepo(DatasetRepoToken).updateConfigById({
      id: datasetId,
      data: {
        apiDatasetServerPatch: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    // 全部由当前用户创建；源目录 manage、文件 read、目标目录只有 read
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateMany(
        { datasetId: new Types.ObjectId(datasetId) },
        { $set: { tmbId: new Types.ObjectId(actor.tmbId) } }
      );
    await grant(String(source._id), ManageRoleVal);
    await grant(String(file._id), ReadRoleVal);
    await grant(String(target._id), ReadRoleVal);

    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
  });
  it('disableSuperAdmin 关闭 API 文件库移动鉴权里的团队 owner 旁路', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { auth, move, datasetId, owner } = await fixture();
    const datasetRepo = injectRepo(DatasetRepoToken);
    await datasetRepo.updateConfigById({
      id: datasetId,
      data: {
        apiDatasetServerPatch: { apiServer: { baseUrl: 'https://example.com' } }
      }
    });
    // 创建者身份仍算 dataset owner（见 assertDatasetPermission），这里把创建者换掉，
    // 让团队 owner 只剩下「超管旁路」这一条路径
    await datasetRepo.transferOwnerById({
      id: datasetId,
      newOwnerTmbId: String(new Types.ObjectId())
    });

    await expect(
      authDatasetCollectionMoves({ ...auth, req: { auth: owner } as any, moves: [move] })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
  });
  it('disableSuperAdmin 不影响普通知识库的团队 owner 旁路', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { auth, move, datasetId, owner } = await fixture();
    await injectRepo(DatasetRepoToken).transferOwnerById({
      id: datasetId,
      newOwnerTmbId: String(new Types.ObjectId())
    });

    await expect(
      authDatasetCollectionMoves({ ...auth, req: { auth: owner } as any, moves: [move] })
    ).resolves.toBeDefined();
  });
  it.each(['source-root', 'target-root'])('根级移动 %s 仍要求团队创建权限', async (mode) => {
    const { auth, move, file, owner } = await fixture();
    if (mode === 'source-root')
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { parentId: null } });
    const selectedMove = {
      ...move,
      targetParentId: mode === 'target-root' ? null : move.targetParentId
    };
    await expect(authDatasetCollectionMoves({ ...auth, moves: [selectedMove] })).rejects.toBe(
      TeamErrEnum.unAuthTeam
    );
    await expect(
      authDatasetCollectionMoves({ ...auth, req: { auth: owner } as any, moves: [selectedMove] })
    ).resolves.toBeDefined();
  });
  it('根级集合移动要求对集合自身具备 manage 权限（开启态）', async () => {
    const { auth, move, file, grant } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { parentId: null } });
    await grant(null, TeamDatasetCreatePermissionVal, PerResourceTypeEnum.team);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
    await grant(String(file._id), WriteRoleVal);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
    await grant(String(file._id), ManageRoleVal);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).resolves.toBeDefined();
  });
  it('根级集合移动要求对集合自身具备 manage 权限（关闭态）', async () => {
    const { auth, move, file, target, actor, datasetId, grant } = await fixture(false);
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { parentId: null } });
    await injectRepo(DatasetCollectionRepoToken).transferOwnerById({
      id: target._id,
      toTmbId: String(actor.tmbId)
    });
    await grant(null, TeamDatasetCreatePermissionVal, PerResourceTypeEnum.team);
    await grant(datasetId, ReadRoleVal, PerResourceTypeEnum.dataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
    await grant(datasetId, WriteRoleVal, PerResourceTypeEnum.dataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unAuthDatasetCollection
    );
    await grant(datasetId, ManageRoleVal, PerResourceTypeEnum.dataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).resolves.toBeDefined();
  });
  it('HTTP 层以空串表示根目录，等价于 null', async () => {
    const { auth, move, owner } = await fixture();
    await expect(
      authDatasetCollectionMoves({ ...auth, moves: [{ ...move, targetParentId: '' }] })
    ).rejects.toBe(TeamErrEnum.unAuthTeam);
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        req: { auth: owner } as any,
        moves: [{ ...move, targetParentId: '' }]
      })
    ).resolves.toBeDefined();
  });
  it('系统 root 可旁路资源 ACL；普通成员不能伪造团队归属', async () => {
    const { auth, move, source, grant } = await fixture();
    await grant(String(source._id), 0);
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        req: { auth: { ...auth.req.auth, isRoot: true } } as any,
        moves: [{ ...move, targetParentId: null }]
      })
    ).resolves.toBeDefined();
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        req: { auth: { ...auth.req.auth, teamId: String(new Types.ObjectId()) } } as any,
        moves: [move]
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
  });
  it.each(['dataset', 'team'])('拒绝损坏的 %s 归属，即使用户是 owner', async (field) => {
    const { auth, move, target, owner } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(target._id) },
        { $set: { [field === 'dataset' ? 'datasetId' : 'teamId']: new Types.ObjectId() } }
      );
    await expect(
      authDatasetCollectionMoves({ ...auth, req: { auth: owner } as any, moves: [move] })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetCollection);
  });
  it('根创建校验 dataset write；空计划需显式知识库，缺失资源和知识库明确拒绝', async () => {
    const { auth, datasetId, move, target, grant } = await fixture();
    await expect(
      authDatasetCollectionMoves({ ...auth, datasetId, moves: [], creationParentIds: [null] })
    ).resolves.toBeDefined();
    await grant(datasetId, ReadRoleVal, PerResourceTypeEnum.dataset);
    await expect(
      authDatasetCollectionMoves({ ...auth, datasetId, moves: [], creationParentIds: [null] })
    ).rejects.toBe(DatasetErrEnum.unAuthDataset);
    await expect(authDatasetCollectionMoves({ ...auth, moves: [] })).rejects.toBe(
      DatasetErrEnum.unExist
    );
    await expect(
      authDatasetCollectionMoves({ ...auth, datasetId: String(new Types.ObjectId()), moves: [] })
    ).rejects.toBe(DatasetErrEnum.unExist);
    await expect(
      authDatasetCollectionMoves({
        ...auth,
        moves: [{ ...move, collectionId: String(new Types.ObjectId()) }]
      })
    ).rejects.toBe(DatasetErrEnum.unExist);
    await injectRepo(DatasetCollectionRepoToken).deleteByIds({ collectionIds: [target._id] });
    await expect(authDatasetCollectionMoves({ ...auth, moves: [move] })).rejects.toBe(
      DatasetErrEnum.unExist
    );
  });
});
