import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import updateHandler from '@/pages/api/core/dataset/collection/update';
import {
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import type {
  CollectionTagValueType,
  DatasetCollectionTagType
} from '@fastgpt/global/core/dataset/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createOceanBaseTestHarness, type OceanBaseTestHarness } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import {
  ManageRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  CreateDatasetCollectionWriteInput,
  DatasetCollectionRepository
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  deleteResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import { countTeamAuditDocs, findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { DbConfigurationError, DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { spyOnRunInTransaction, spyOnWithMongoCommitTimeout } from '@test/utils/dalTransactionSpy';
import {
  HYBRID_AUTH_OCEANBASE_TABLES,
  restoreMongoRuntime,
  selectCoreOceanBaseDdls,
  withHybridOceanBaseMongoRuntime,
  type SeededPermissionRow
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

const hybridBoundaryTables = [
  'datasets',
  'dataset_ancestors',
  'dataset_collections',
  'dataset_collection_tag_values',
  ...HYBRID_AUTH_OCEANBASE_TABLES
] as const;
const hybridBoundaryDdls = selectCoreOceanBaseDdls(hybridBoundaryTables);
let sharedObHarness: OceanBaseTestHarness | undefined;
let sharedObUrl: string | undefined;

beforeAll(async () => {
  const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
  if (!obUri) return;
  sharedObHarness = await createOceanBaseTestHarness({
    uri: obUri,
    tables: [...hybridBoundaryTables],
    ddls: hybridBoundaryDdls
  });
  const row = await sharedObHarness.db
    .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
    .executeTakeFirstOrThrow();
  const parsedUrl = new URL(obUri);
  parsedUrl.pathname = `/${row.db}`;
  sharedObUrl = parsedUrl.toString();
  await restoreMongoRuntime();
}, 60_000);

afterAll(async () => {
  await closeDbRuntime();
  await sharedObHarness?.close();
  sharedObHarness = undefined;
  sharedObUrl = undefined;
  configureDalRuntime({ dialect: 'mongo' });
}, 60_000);

const datasetCollectionRepoOverrides = vi.hoisted((): Partial<DatasetCollectionRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: datasetCollectionRepoOverrides
  });
});

const createCollectionDoc = async (
  item: Omit<CreateDatasetCollectionWriteInput, 'nameSortKey'>
) => {
  const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [{ ...item, nameSortKey: buildDatasetCollectionNameSortKey(item.name) }]
  });
  return created;
};

const findCollectionById = (id: string) => injectRepo(DatasetCollectionRepoToken).findById({ id });

afterEach(() => {
  resetDalRepoOverrides(datasetCollectionRepoOverrides);
  vi.restoreAllMocks();
});

const fixture = async () => {
  const users = await getFakeUsers(1);
  const actor = users.members[0];
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId: String(actor.teamId),
      tmbId: String(users.owner.tmbId),
      name: 'update-test',
      collectionPermissionEnabled: true
    }
  });
  const datasetId = String(dataset._id);
  const source = await createCollectionDoc({
    teamId: String(actor.teamId),
    datasetId,
    tmbId: String(users.owner.tmbId),
    name: 'source',
    type: DatasetCollectionTypeEnum.folder,
    inheritPermission: false
  });
  const target = await createCollectionDoc({
    teamId: String(actor.teamId),
    datasetId,
    tmbId: String(users.owner.tmbId),
    name: 'target',
    type: DatasetCollectionTypeEnum.folder,
    inheritPermission: false
  });
  const file = await createCollectionDoc({
    teamId: String(actor.teamId),
    datasetId,
    tmbId: String(users.owner.tmbId),
    name: 'file',
    type: DatasetCollectionTypeEnum.apiFile,
    parentId: source._id,
    inheritPermission: false
  });
  const grant = async (
    resourceId: string,
    permission: number,
    resourceType = PerResourceTypeEnum.collection
  ) => {
    await deleteResourcePermissionDocs({
      teamId: actor.teamId,
      resourceType,
      resourceId,
      tmbId: actor.tmbId
    });
    await insertResourcePermissionDoc({
      teamId: actor.teamId,
      resourceType,
      resourceId,
      tmbId: actor.tmbId,
      permission
    });
  };
  await grant(datasetId, WriteRoleVal, PerResourceTypeEnum.dataset);
  await grant(String(source._id), ManageRoleVal);
  await grant(String(target._id), ManageRoleVal);
  await grant(String(file._id), ReadRoleVal);
  return { actor, owner: users.owner, dataset, datasetId, source, target, file, grant };
};

describe('update collection', () => {
  it('scopes move ancestor lookups to the source dataset', async () => {
    const { owner, source, target, file } = await fixture();
    const otherDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'other-dataset'
      }
    });
    const foreignAncestor = await createCollectionDoc({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      datasetId: otherDataset._id,
      name: 'foreign-ancestor',
      type: DatasetCollectionTypeEnum.folder
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(target._id) },
        { $set: { parentId: new Types.ObjectId(foreignAncestor._id) } }
      );
    const result = await Call(updateHandler, {
      auth: owner,
      body: { id: String(file._id), parentId: String(target._id) }
    });
    expect(result.error).toBe(CommonErrEnum.invalidParams);
    expect(String((await findCollectionById(file._id))?.parentId)).toBe(String(source._id));
  });

  it('普通移动复用批量鉴权，只解析一次身份并实际落库', async () => {
    const { actor, file, target } = await fixture();
    const realSetParentAndInheritPermission = injectRepo(
      DatasetCollectionRepoToken
    ).setParentAndInheritPermission;
    const setParentAndInheritPermission = vi.fn(realSetParentAndInheritPermission);
    const realUpdateMetadataById = injectRepo(DatasetCollectionRepoToken).updateMetadataById;
    const updateMetadataById = vi.fn(realUpdateMetadataById);
    datasetCollectionRepoOverrides.setParentAndInheritPermission = setParentAndInheritPermission;
    datasetCollectionRepoOverrides.updateMetadataById = updateMetadataById;
    vi.mocked(parseHeaderCert).mockClear();
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), parentId: String(target._id) }
    });
    expect(result.code).toBe(200);
    expect(parseHeaderCert).toHaveBeenCalledTimes(1);
    expect(setParentAndInheritPermission).toHaveBeenCalledExactlyOnceWith({
      id: String(file._id),
      parentId: String(target._id),
      inheritPermission: false,
      tx: expect.anything()
    });
    expect(updateMetadataById).not.toHaveBeenCalled();
    expect(String((await findCollectionById(file._id))?.parentId)).toBe(String(target._id));
  });
  it('skips metadata writes when no fields are provided', async () => {
    const { owner, file } = await fixture();
    const realUpdateMetadataById = injectRepo(DatasetCollectionRepoToken).updateMetadataById;
    const updateMetadataById = vi.fn(realUpdateMetadataById);
    datasetCollectionRepoOverrides.updateMetadataById = updateMetadataById;

    const result = await Call(updateHandler, {
      auth: owner,
      body: { id: String(file._id) }
    });

    expect(result.code).toBe(200);
    expect(updateMetadataById).not.toHaveBeenCalled();
  });

  it('persists false and empty tags in a non-empty metadata update', async () => {
    const { owner, file } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { forbid: true } });
    const realUpdateMetadataById = injectRepo(DatasetCollectionRepoToken).updateMetadataById;
    const updateMetadataById = vi.fn(realUpdateMetadataById);
    datasetCollectionRepoOverrides.updateMetadataById = updateMetadataById;

    const result = await Call(updateHandler, {
      auth: owner,
      body: { id: String(file._id), forbid: false, tags: [] }
    });

    expect(result.code).toBe(200);
    expect(updateMetadataById).toHaveBeenCalledExactlyOnceWith({
      id: String(file._id),
      forbid: false,
      tags: [],
      tx: expect.anything()
    });
    expect(await findCollectionById(file._id)).toMatchObject({
      forbid: false,
      tags: []
    });
  });

  it('system root updates collections across team boundaries using the resource team', async () => {
    const { owner, file } = await fixture();
    const root = await getRootUser();

    const result = await Call(updateHandler, {
      auth: root,
      body: { id: String(file._id), name: 'root-renamed' }
    });

    expect(result.code).toBe(200);
    expect((await findCollectionById(file._id))?.name).toBe('root-renamed');
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({
        teamId: owner.teamId,
        event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME
      });
      expect(logs).toHaveLength(1);
      expect(String(logs[0].tmbId)).toBe(root.tmbId);
    });
  });
  it('externalFileId 定位的 ObjectId 可正常移动，身份只解析一次', async () => {
    const { actor, datasetId, file, target } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(file._id) },
        { $set: { externalFileId: 'external-move' } }
      );
    vi.mocked(parseHeaderCert).mockClear();
    const result = await Call(updateHandler, {
      auth: actor,
      body: { datasetId, externalFileId: 'external-move', parentId: String(target._id) }
    });
    expect(result.code).toBe(200);
    expect(String((await findCollectionById(file._id))?.parentId)).toBe(String(target._id));
  });
  it.each(['source', 'target'] as const)('%s 只有 write 拒绝移动，保持原位置', async (side) => {
    const context = await fixture();
    await context.grant(String(context[side]._id), WriteRoleVal);
    const result = await Call(updateHandler, {
      auth: context.actor,
      body: { id: String(context.file._id), parentId: String(context.target._id) }
    });
    expect(result.code).not.toBe(200);
    expect(String((await findCollectionById(context.file._id))?.parentId)).toBe(
      String(context.source._id)
    );
  });
  it('普通字段修改要求节点 manage：write 被拒、manage 通过', async () => {
    const { actor, file, grant } = await fixture();
    const body = { id: String(file._id), name: 'renamed' };
    // fixture 只给 file 授予 read
    expect((await Call(updateHandler, { auth: actor, body })).code).not.toBe(200);
    await grant(String(file._id), WriteRoleVal);
    expect((await Call(updateHandler, { auth: actor, body })).code).not.toBe(200);
    await grant(String(file._id), ManageRoleVal);
    expect((await Call(updateHandler, { auth: actor, body })).code).toBe(200);
    expect((await findCollectionById(file._id))?.name).toBe('renamed');
  });
  it('移动同请求携带字段更新时仍要求节点 manage，不能借移动绕过', async () => {
    const { actor, file, source, target } = await fixture();
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), parentId: String(target._id), name: 'renamed' }
    });
    expect(result.code).not.toBe(200);
    const updated = await findCollectionById(file._id);
    expect(updated?.name).toBe('file');
    expect(String(updated?.parentId)).toBe(String(source._id));
  });
  it('externalFileId 定位只需 dataset read，更新由节点 manage 把关', async () => {
    const { actor, datasetId, file, grant } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(file._id) },
        { $set: { externalFileId: 'external-meta' } }
      );
    await grant(datasetId, ReadRoleVal, PerResourceTypeEnum.dataset);
    await grant(String(file._id), ManageRoleVal);

    const result = await Call(updateHandler, {
      auth: actor,
      body: { datasetId, externalFileId: 'external-meta', name: 'renamed-by-external' }
    });
    expect(result.code).toBe(200);
    expect((await findCollectionById(file._id))?.name).toBe('renamed-by-external');
  });
  it('权限允许时仍拒绝父目录移入后代', async () => {
    const { owner, source, target } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(target._id) },
        { $set: { parentId: new Types.ObjectId(source._id) } }
      );
    const result = await Call(updateHandler, {
      auth: owner,
      body: { id: String(source._id), parentId: String(target._id) }
    });
    expect(result.code).not.toBe(200);
    expect((await findCollectionById(source._id))?.parentId).toBeNull();
  });
  it('parentId 为空串移回根目录时校验团队创建权限并落库为 null', async () => {
    const { actor, owner, file, source } = await fixture();
    const denied = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), parentId: '' }
    });
    expect(denied.code).not.toBe(200);
    expect(String((await findCollectionById(file._id))?.parentId)).toBe(String(source._id));

    const allowed = await Call(updateHandler, {
      auth: owner,
      body: { id: String(file._id), parentId: '' }
    });
    expect(allowed.code).toBe(200);
    expect((await findCollectionById(file._id))?.parentId).toBeNull();
  });

  it('rejects moving a root collection when the member only has read permission on it', async () => {
    const { actor, file, target, grant } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { parentId: null } });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.team,
      teamId: actor.teamId,
      resourceId: null,
      tmbId: actor.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const denied = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), parentId: String(target._id) }
    });
    expect(denied.code).toBe(500);
    expect(denied.error).toBe(DatasetErrEnum.unAuthDatasetCollection);
    expect((await findCollectionById(file._id))?.parentId).toBeNull();

    await grant(String(file._id), ManageRoleVal);
    const allowed = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), parentId: String(target._id) }
    });
    expect(allowed.code).toBe(200);
    expect(String((await findCollectionById(file._id))?.parentId)).toBe(String(target._id));
  });
  it('为重命名、移动和启用状态分别写入一条内容对象审计', async () => {
    const { actor, file, target, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);

    expect(
      (
        await Call(updateHandler, {
          auth: actor,
          body: { id: String(file._id), name: 'renamed' }
        })
      ).code
    ).toBe(200);
    expect(
      (
        await Call(updateHandler, {
          auth: actor,
          body: { id: String(file._id), parentId: String(target._id) }
        })
      ).code
    ).toBe(200);
    expect(
      (
        await Call(updateHandler, {
          auth: actor,
          body: { id: String(file._id), forbid: true }
        })
      ).code
    ).toBe(200);

    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs(
          {
            teamId: actor.teamId,
            event: {
              $in: [
                DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
                DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
                DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE
              ]
            }
          },
          { sort: { timestamp: 1 } }
        );

        expect(logs).toHaveLength(3);
        expect(logs.map((log) => ({ event: log.event, metadata: log.metadata ?? {} }))).toEqual([
          {
            event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
            metadata: { oldName: 'file', newName: 'renamed' }
          },
          {
            event: DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
            metadata: {
              oldPath: 'update-test/source/renamed',
              newPath: 'update-test/target/renamed'
            }
          },
          {
            event: DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
            metadata: {}
          }
        ]);
      },
      { timeout: 5000 }
    );
  });

  it('重命名与移动合并时仍各自一条日志，位置使用新名称', async () => {
    const { actor, file, target, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);

    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), name: 'renamed', parentId: String(target._id) }
    });
    expect(result.code).toBe(200);

    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs(
          {
            teamId: actor.teamId,
            event: {
              $in: [
                DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
                DatasetAuditEventEnum.DATASET_COLLECTION_MOVE
              ]
            }
          },
          { sort: { timestamp: 1 } }
        );

        expect(logs.map((log) => log.event)).toEqual([
          DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
          DatasetAuditEventEnum.DATASET_COLLECTION_MOVE
        ]);
        expect(logs[1].metadata).toEqual({
          oldPath: 'update-test/source/file',
          newPath: 'update-test/target/renamed'
        });
      },
      { timeout: 5000 }
    );
  });

  it('鉴权后另一请求禁用集合，本次恢复启用仍记录真实状态变化', async () => {
    const { actor, file, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);
    const origRunInTransaction = dalTransaction.runInTransaction;

    // 外层请求已读到 forbid=false，在进入事务前让另一个完整请求先提交禁用。
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementationOnce(
      async (callback, options) => {
        const concurrent = await Call(updateHandler, {
          auth: actor,
          body: { id: String(file._id), forbid: true }
        });
        expect(concurrent.code).toBe(200);
        return origRunInTransaction(callback, options);
      }
    );
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), forbid: false }
    });

    expect(result.code).toBe(200);
    expect((await findCollectionById(file._id))?.forbid).toBe(false);
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({
        teamId: actor.teamId,
        event: {
          $in: [
            DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
            DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE
          ]
        }
      });
      expect(logs).toHaveLength(2);
      expect(logs.map((log) => log.event).sort()).toEqual([
        DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
        DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE
      ]);
    });
  });

  it('事务重试重新读取名称和位置，只审计最终提交的差异', async () => {
    const { actor, file, source, target, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);
    const origRunInTransaction = dalTransaction.runInTransaction;
    let attempts = 0;

    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementationOnce((callback, options) =>
      origRunInTransaction(async (tx) => {
        attempts += 1;
        if (attempts === 2) {
          // 第一次尝试已回滚，模拟另一请求抢先完成改名和移动。
          await connectionMongo.connection.db!.collection('dataset_collections').updateOne(
            { _id: new Types.ObjectId(file._id) },
            {
              $set: {
                name: 'concurrent',
                nameSortKey: buildDatasetCollectionNameSortKey('concurrent'),
                parentId: new Types.ObjectId(target._id)
              }
            }
          );
        }
        const result = await callback(tx);
        if (attempts === 1) {
          throw new DbTransactionConflictError(new Error('retry-audit-snapshot'));
        }
        return result;
      }, options)
    );
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), name: 'renamed', parentId: String(source._id) }
    });

    expect(result.code).toBe(200);
    expect(attempts).toBe(2);
    const updated = await findCollectionById(file._id);
    expect(updated?.name).toBe('renamed');
    expect(String(updated?.parentId)).toBe(String(source._id));
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs(
        {
          teamId: actor.teamId,
          event: {
            $in: [
              DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
              DatasetAuditEventEnum.DATASET_COLLECTION_MOVE
            ]
          }
        },
        { sort: { _id: 1 } }
      );
      expect(logs.map((log) => ({ event: log.event, metadata: log.metadata }))).toEqual([
        {
          event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
          metadata: {
            oldName: 'concurrent',
            newName: 'renamed'
          }
        },
        {
          event: DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
          metadata: {
            oldPath: 'update-test/target/concurrent',
            newPath: 'update-test/source/renamed'
          }
        }
      ]);
    });
  });

  it('事务回滚时不记录属性变更', async () => {
    const { actor, file, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);
    const origRunInTransaction = dalTransaction.runInTransaction;
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementationOnce((callback, options) =>
      origRunInTransaction(async (tx) => {
        await callback(tx);
        throw new Error('abort-attribute-update');
      }, options)
    );
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), name: 'rolled-back', forbid: true }
    });

    expect(result.code).not.toBe(200);
    const updated = await findCollectionById(file._id);
    expect(updated?.name).toBe('file');
    expect(Boolean(updated?.forbid)).toBe(false);
    expect(await countTeamAuditDocs({ teamId: actor.teamId })).toBe(0);
  });

  it('无实际变更时不写入审计', async () => {
    const { actor, file, grant } = await fixture();
    await grant(String(file._id), ManageRoleVal);

    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), name: 'file', forbid: false }
    });
    expect(result.code).toBe(200);

    const logs = await findTeamAuditDocs({
      teamId: actor.teamId,
      event: {
        $in: [
          DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
          DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
          DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE,
          DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE
        ]
      }
    });
    expect(logs).toHaveLength(0);
  });

  it('文件夹禁用只记录文件夹自身，子 collection 只执行状态级联', async () => {
    const { actor, source, file } = await fixture();
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(source._id), forbid: true }
    });

    expect(result.code).toBe(200);
    expect((await findCollectionById(file._id))?.forbid).toBe(true);

    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs({
          teamId: actor.teamId,
          event: DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE
        });
        expect(logs).toHaveLength(1);
        expect(logs[0].metadata ?? {}).toEqual({});
      },
      { timeout: 5000 }
    );
  });
});

describe('update collection tag audit', () => {
  /** 使用真实标签定义和持久化旧值，验证公开入口与专用标签接口的审计语义一致。 */
  const tagFixture = async ({
    tagType = 'string',
    initialValue
  }: {
    tagType?: DatasetCollectionTagType;
    initialValue?: CollectionTagValueType['value'];
  }) => {
    const context = await fixture();
    const { actor, file, datasetId, grant } = context;
    await grant(String(file._id), ManageRoleVal);
    const tag = await injectRepo(DatasetCollectionTagV2RepoToken).create({
      teamId: actor.teamId,
      datasetId: String(datasetId),
      tag: '部门',
      tagType: DatasetCollectionTagTypeEnum[tagType]
    });
    const tagId = String(tag._id);
    if (initialValue !== undefined) {
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(file._id) },
          { $set: { tags: [{ tagId, value: initialValue }] } }
        );
    }
    return { ...context, tagId };
  };

  it('仅清空标签时记录实际移除的标签', async () => {
    const { actor, file } = await tagFixture({ initialValue: '研发部' });
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), tags: [] }
    });

    expect(result.code).toBe(200);
    expect((await findCollectionById(file._id))?.tags).toEqual([]);
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({ teamId: actor.teamId });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_REMOVE,
        metadata: { tagName: '部门' }
      });
    });
  });

  it.each([
    { tagType: 'string', initialValue: undefined, value: '', storedValue: '', action: 'add' },
    {
      tagType: 'string',
      initialValue: '研发部',
      value: '销售部',
      storedValue: '销售部',
      action: 'add'
    },
    { tagType: 'number', initialValue: 1, value: '0', storedValue: 0, action: 'add' },
    { tagType: 'number', initialValue: 1, value: '1.00', storedValue: 1, action: 'none' },
    {
      tagType: 'array',
      initialValue: ['研发部', '测试部'],
      value: ['研发部'],
      storedValue: ['研发部'],
      action: 'remove'
    },
    {
      tagType: 'array',
      initialValue: ['研发部', '测试部'],
      value: ['测试部', '研发部', '研发部'],
      storedValue: ['测试部', '研发部', '研发部'],
      action: 'none'
    }
  ] satisfies Array<{
    tagType: DatasetCollectionTagType;
    initialValue?: CollectionTagValueType['value'];
    value: CollectionTagValueType['value'];
    storedValue: CollectionTagValueType['value'];
    action: 'add' | 'remove' | 'none';
  }>)(
    '按实际写入值审计 $tagType 标签：$action',
    async ({ tagType, initialValue, value, storedValue, action }) => {
      const { actor, file, tagId } = await tagFixture({ tagType, initialValue });
      const result = await Call(updateHandler, {
        auth: actor,
        body: { id: String(file._id), tags: [{ tag: '部门', value }] }
      });

      expect(result.code).toBe(200);
      expect((await findCollectionById(file._id))?.tags).toEqual([{ tagId, value: storedValue }]);
      await vi.waitFor(async () => {
        const logs = await findTeamAuditDocs({ teamId: actor.teamId });
        expect(logs).toHaveLength(action === 'none' ? 0 : 1);
        if (action !== 'none') {
          expect(logs[0]).toMatchObject({
            event:
              action === 'add'
                ? DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD
                : DatasetAuditEventEnum.DATASET_COLLECTION_TAG_REMOVE,
            metadata: { tagName: '部门' }
          });
        }
      });
    }
  );

  it('重命名与替换标签合并提交时同时记录属性、新增和移除', async () => {
    const { actor, file, datasetId } = await tagFixture({ initialValue: '研发部' });
    await injectRepo(DatasetCollectionTagV2RepoToken).create({
      teamId: actor.teamId,
      datasetId: String(datasetId),
      tag: '优先级',
      tagType: DatasetCollectionTagTypeEnum.string
    });
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), name: 'renamed', tags: [{ tag: '优先级', value: 'P0' }] }
    });

    expect(result.code).toBe(200);
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({ teamId: actor.teamId }, { sort: { _id: 1 } });
      expect(logs).toHaveLength(3);
      expect(logs).toMatchObject([
        {
          event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
          metadata: { oldName: 'file', newName: 'renamed' }
        },
        {
          event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
          metadata: { tagName: '优先级' }
        },
        {
          event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_REMOVE,
          metadata: { tagName: '部门' }
        }
      ]);
    });
  });

  it('旧格式字符串输入规范化后也记录标签变更', async () => {
    const { actor, file } = await tagFixture({});
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), tags: ['研发部', '测试部'] }
    });

    expect(result.code).toBe(200);
    const carrier = await injectRepo(DatasetCollectionTagV2RepoToken).findMigrationCarrier({
      teamId: actor.teamId,
      datasetId: String(file.datasetId)
    });
    expect(carrier).not.toBeNull();
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({ teamId: actor.teamId });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
        metadata: { tagName: carrier?.tag }
      });
    });
  });

  it('标签写入失败时回滚且不记录审计', async () => {
    const { actor, file, tagId } = await tagFixture({ initialValue: '研发部' });
    datasetCollectionRepoOverrides.updateMetadataById = vi
      .fn()
      .mockRejectedValueOnce(new Error('write-failed'));
    const result = await Call(updateHandler, {
      auth: actor,
      body: { id: String(file._id), tags: [] }
    });

    expect(result.code).not.toBe(200);
    expect((await findCollectionById(file._id))?.tags).toEqual([{ tagId, value: '研发部' }]);
    expect(await countTeamAuditDocs({ teamId: actor.teamId })).toBe(0);
  });
});

it('rejects moving into a leaf even when the target is manageable', async () => {
  const { owner, source, target } = await fixture();
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(target._id) },
      { $set: { type: DatasetCollectionTypeEnum.virtual } }
    );
  const res = await Call(updateHandler, {
    auth: owner,
    body: { id: String(source._id), parentId: String(target._id) }
  });
  expect(res.error).toBe(CommonErrEnum.invalidParams);
  expect((await findCollectionById(source._id))?.parentId).toBeNull();
});

describe('update collection syncChildren', () => {
  it('updates syncChildren on an API folder with Manage permission and rejects Write-only', async () => {
    const { actor, owner, datasetId, grant } = await fixture();
    const apiFolder = await createCollectionDoc({
      teamId: String(actor.teamId),
      datasetId,
      tmbId: String(owner.tmbId),
      name: 'api-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir',
      syncChildren: true,
      inheritPermission: false
    });
    await grant(String(apiFolder._id), WriteRoleVal);

    const denied = await Call(updateHandler, {
      auth: actor,
      body: { id: String(apiFolder._id), syncChildren: false }
    });
    expect(denied.error).toBe(DatasetErrEnum.unAuthDatasetCollection);
    expect((await findCollectionById(apiFolder._id))?.syncChildren).toBe(true);

    await injectRepo(DatasetRepoToken).updateSyncScope({
      teamId: String(actor.teamId),
      datasetId,
      syncAll: true
    });
    await grant(String(apiFolder._id), ManageRoleVal);
    const allowed = await Call(updateHandler, {
      auth: actor,
      body: { id: String(apiFolder._id), syncChildren: false }
    });
    expect(allowed.code).toBe(200);
    expect((await findCollectionById(apiFolder._id))?.syncChildren).toBe(false);
    expect((await injectRepo(DatasetRepoToken).findById({ id: datasetId }))?.syncAll).toBe(false);
  });

  it('rejects syncChildren updates on non-API folders and non-folder files', async () => {
    const { owner, source, file } = await fixture();
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne({ _id: new Types.ObjectId(file._id) }, { $set: { apiFileId: 'remote-file' } });

    const manualFolderRes = await Call(updateHandler, {
      auth: owner,
      body: { id: String(source._id), syncChildren: false }
    });
    expect(manualFolderRes.error).toBe(CommonErrEnum.invalidParams);

    const apiFileRes = await Call(updateHandler, {
      auth: owner,
      body: { id: String(file._id), syncChildren: false }
    });
    expect(apiFileRes.error).toBe(CommonErrEnum.invalidParams);
  });

  it('routes tagless update to OceanBase and fails closed before callback for legacy-tagged updates in mixed mode after OB-14 and OB-19', async () => {
    const { owner, dataset, file } = await fixture();
    const { calls: txCalls } = spyOnRunInTransaction();
    const authTeamId = String(owner.teamId);
    const mockQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const datasetPermissionRow: SeededPermissionRow = {
      _id: createEntityId(),
      team_id: authTeamId,
      resource_type: PerResourceTypeEnum.dataset,
      resource_id: String(dataset._id),
      resource_id_is_null: 0,
      resource_name: '',
      collaborator_type: 'tmb',
      collaborator_id: String(owner.tmbId),
      permission: ManageRoleVal
    };

    await withHybridOceanBaseMongoRuntime(
      async () => {
        if (sharedObUrl) {
          await injectRepo(DatasetRepoToken).create({
            data: {
              _id: String(dataset._id),
              teamId: String(dataset.teamId),
              tmbId: String(dataset.tmbId),
              name: dataset.name,
              collectionPermissionEnabled: true
            }
          });
          await createCollectionDoc({
            _id: String(file._id),
            teamId: String(file.teamId),
            datasetId: String(file.datasetId),
            tmbId: String(file.tmbId),
            name: file.name,
            type: file.type,
            inheritPermission: false
          });
          await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
            teamId: authTeamId,
            resourceType: PerResourceTypeEnum.dataset,
            resourceId: String(dataset._id),
            collaborator: { tmbId: String(owner.tmbId) },
            permission: ManageRoleVal
          });
        }

        const taglessStart = txCalls.length;
        const taglessRes = await Call(updateHandler, {
          auth: owner,
          body: { id: String(file._id), name: 'mixed-mode-renamed' }
        });
        expect(taglessRes.code).toBe(200);
        const taglessCalls = txCalls
          .slice(taglessStart)
          .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
        expect(taglessCalls).toHaveLength(1);
        expect(taglessCalls[0]!.repos).toEqual([
          DatasetCollectionRepoToken,
          DatasetRepoToken,
          ResourcePermissionRepoToken
        ]);
        expect(taglessCalls[0]!.callbackRan).toBe(true);
        if (sharedObUrl) {
          expect((await findCollectionById(String(file._id)))?.name).toBe('mixed-mode-renamed');
        }

        const taggedStart = txCalls.length;
        const taggedWriteStart = mockQueries.length;
        const { calls: resolveCalls, restore: restoreResolveSpy } = spyOnWithMongoCommitTimeout();
        const taggedResolveStart = resolveCalls.length;
        try {
          const taggedRes = await Call(updateHandler, {
            auth: owner,
            body: { id: String(file._id), name: 'must-not-persist', tags: ['mixed-tag'] }
          });
          expect(taggedRes.code).not.toBe(200);
          const taggedResolves = resolveCalls
            .slice(taggedResolveStart)
            .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
          expect(taggedResolves).toHaveLength(1);
          expect(taggedResolves[0]!.repos).toEqual([
            DatasetCollectionRepoToken,
            DatasetRepoToken,
            ResourcePermissionRepoToken,
            DatasetCollectionTagV2RepoToken,
            DatasetCollectionTagRepoToken
          ]);
          expect(taggedResolves[0]!.error).toBeInstanceOf(DbConfigurationError);
          const taggedCalls = txCalls
            .slice(taggedStart)
            .filter((call) => call.repos.includes(DatasetCollectionRepoToken));
          expect(taggedCalls).toHaveLength(0);
        } finally {
          restoreResolveSpy();
        }
        if (sharedObUrl) {
          expect((await findCollectionById(String(file._id)))?.name).toBe('mixed-mode-renamed');
        } else {
          expect(
            mockQueries
              .slice(taggedWriteStart)
              .filter((q) => !q.sql.trimStart().toLowerCase().startsWith('select'))
          ).toHaveLength(0);
        }
      },
      {
        oceanBaseUrl: sharedObUrl,
        seededPermissionRows: [datasetPermissionRow],
        authTeamId,
        owner: {
          userId: String(owner.userId),
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        mockObHandler: (query) => {
          mockQueries.push({ sql: query.sql, parameters: query.parameters });
          const sqlLower = query.sql.trimStart().toLowerCase();
          if (!sqlLower.startsWith('select')) {
            return { rows: [], numAffectedRows: BigInt(1) };
          }
          if (query.sql.includes('`dataset_collections`')) {
            return {
              rows: [
                {
                  _id: String(file._id),
                  parent_id: null,
                  team_id: String(file.teamId),
                  tmb_id: String(file.tmbId),
                  dataset_id: String(file.datasetId),
                  type: file.type,
                  name: file.name,
                  tags_json: JSON.stringify([]),
                  create_time: new Date(),
                  update_time: new Date(),
                  file_id: null,
                  chunk_image_prefix_id: null,
                  raw_link: null,
                  api_file_id: null,
                  external_file_id: null,
                  external_file_url: null,
                  raw_text_length: null,
                  hash_raw_text: null,
                  parse_incomplete: null,
                  metadata_json: JSON.stringify({}),
                  forbid: null,
                  inherit_permission: 0,
                  custom_pdf_parse: null,
                  api_file_parent_id: null,
                  sync_children: null,
                  training_type: null,
                  chunk_trigger_type: null,
                  chunk_trigger_min_size: null,
                  data_enhance_collection_name: null,
                  image_index: null,
                  auto_indexes: null,
                  index_prefix_title: null,
                  chunk_setting_mode: null,
                  chunk_split_mode: null,
                  paragraph_chunk_ai_mode: null,
                  paragraph_chunk_deep: null,
                  paragraph_chunk_min_size: null,
                  chunk_size: null,
                  chunk_splitter: null,
                  index_size: null,
                  qa_prompt: null,
                  training_status: null,
                  training_paused_at: null,
                  training_revision: null,
                  training_run_id: null,
                  training_usage_id: null,
                  training_parse_status: null,
                  training_parse_run_id: null,
                  training_parse_clear_before_promote: null,
                  training_parse_next_promote_seq: null,
                  training_parse_raw_text_s3_key: null,
                  training_json: null
                }
              ]
            };
          }
          if (query.sql.includes('`datasets`')) {
            return {
              rows: [
                {
                  _id: String(dataset._id),
                  parent_id: null,
                  ancestor_ids_json: null,
                  user_id: null,
                  team_id: String(dataset.teamId),
                  tmb_id: String(dataset.tmbId),
                  type: dataset.type,
                  avatar: dataset.avatar ?? '/icon/logo.svg',
                  name: dataset.name,
                  intro: dataset.intro ?? '',
                  create_time: new Date(),
                  update_time: new Date(),
                  vector_model: null,
                  vector_model_id: null,
                  agent_model: null,
                  agent_model_id: null,
                  vlm_model: null,
                  vlm_model_id: null,
                  website_config_json: null,
                  website_rebuild_pending: null,
                  chunk_settings_json: null,
                  sangfor_file_parse_config_json: null,
                  inherit_permission: 1,
                  collection_permission_enabled: 1,
                  collection_permission_task_enable: null,
                  collection_permission_task_json: null,
                  collection_permission_task_updated_at: null,
                  collection_permission_version: 0,
                  model_issues_json: null,
                  has_model_issues: 0,
                  rebuild_task_json: null,
                  rebuild_task_run_id: null,
                  rebuild_task_step: null,
                  rebuild_task_updated_at: null,
                  sync_scope_version: 0,
                  vector_data_json: null,
                  api_dataset_server_json: null,
                  delete_time: null,
                  auto_sync: null,
                  next_sync_at: null,
                  sync_all: 0,
                  external_read_url: null,
                  default_permission: null,
                  api_server_json: null,
                  feishu_server_json: null,
                  yuque_server_json: null,
                  dingtalk_server_json: null
                }
              ]
            };
          }
          return { rows: [] };
        }
      }
    );
    expect((await findCollectionById(file._id))?.name).toBe(file.name);
  });
});
