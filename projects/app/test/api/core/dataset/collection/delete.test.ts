import deleteHandler from '@/pages/api/core/dataset/collection/delete';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  ManageRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { buildApiFileRecords, toApiFileDirId } from '@fastgpt/service/core/dataset/apiDataset/tree';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  CreateDatasetCollectionWriteInput,
  DatasetCollectionRepository
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { s3FileDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/s3FileDelete';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';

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

/**
 * 建立 dataset 与一个 file collection：dataset owner 与 collection owner 分离，用于验证删除门槛。
 * collectionPermissionEnabled 仅在启用态用例中为 true（启用态权限只读 collection 自身 ACL 快照）。
 */
const createDatasetWithCollection = async ({
  teamId,
  datasetTmbId,
  collectionTmbId,
  collectionPermissionEnabled = false
}: {
  teamId: string;
  datasetTmbId: string;
  collectionTmbId: string;
  collectionPermissionEnabled?: boolean;
}) => {
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'delete-permission',
      teamId: String(teamId),
      tmbId: String(datasetTmbId),
      vectorModel: 'test',
      agentModel: 'test',
      collectionPermissionEnabled
    }
  });
  const collection = await createCollectionDoc({
    name: 'file',
    type: DatasetCollectionTypeEnum.file,
    teamId: String(teamId),
    tmbId: String(collectionTmbId),
    datasetId: dataset._id
  });

  return { dataset, collection };
};

describe('delete collection permission', () => {
  beforeEach(() => {
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
  });
  afterEach(() => {
    resetDalRepoOverrides(datasetCollectionRepoOverrides);
    vi.restoreAllMocks();
  });

  it('records each selected collection once without expanding implicitly deleted descendants', async () => {
    const { owner } = await getFakeUsers(1);
    const { dataset, collection } = await createDatasetWithCollection({
      teamId: owner.teamId,
      datasetTmbId: owner.tmbId,
      collectionTmbId: owner.tmbId
    });
    const folder = await createCollectionDoc({
      name: 'folder',
      type: DatasetCollectionTypeEnum.folder,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      datasetId: dataset._id
    });
    const child = await createCollectionDoc({
      name: 'implicit-child',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      datasetId: dataset._id,
      parentId: folder._id
    });
    vi.mocked(addAuditLog).mockClear();

    const response = await Call(deleteHandler, {
      auth: owner,
      body: {
        collectionIds: [
          String(collection._id).toUpperCase(),
          String(folder._id),
          String(collection._id).toUpperCase()
        ]
      }
    });

    expect(response.code).toBe(200);
    expect(
      await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
        _id: {
          $in: [collection._id, folder._id, child._id].map((id) => new Types.ObjectId(id))
        }
      })
    ).toBe(0);
    expect(addAuditLog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        resources: [collection, folder].map((item) => ({
          type: item.type === DatasetCollectionTypeEnum.folder ? 'collectionFolder' : 'collection',
          id: String(item._id),
          name: item.name,
          datasetId: String(dataset._id),
          collectionType: item.type,
          deleted: true
        }))
      })
    );
  });

  it('only deletes S3 files whose key belongs to the collection dataset', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId
    });
    // 脏数据：collection.fileId 指向另一个 dataset 的 key
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(collection._id) },
        { $set: { fileId: 'dataset/507f1f77bcf86cd799439099/foreign.pdf' } }
      );

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(collection._id)] }
    });

    expect(response.code, JSON.stringify(response)).toBe(200);
    // 外库 key 不进入删除名单，避免跨库物理删除
    expect(s3FileDeleteMQService.addJob).not.toHaveBeenCalled();
    expect(String(dataset._id)).toBeTruthy();
  });

  it.each([false, true])(
    'keeps source-file deletion separate from another collection image (managed: %s)',
    async (managed) => {
      const users = await getFakeUsers(1);
      const member = users.members[0];
      const { dataset, collection } = await createDatasetWithCollection({
        teamId: users.owner.teamId,
        datasetTmbId: member.tmbId,
        collectionTmbId: member.tmbId
      });
      const ownFileId = managed
        ? `dataset/${dataset._id}/chunk-images/${'1'.repeat(24)}/file/${'a'.repeat(32)}.png`
        : `dataset/${dataset._id}/own.pdf`;
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne({ _id: new Types.ObjectId(collection._id) }, { $set: { fileId: ownFileId } });

      const response = await Call(deleteHandler, {
        auth: member,
        body: { collectionIds: [String(collection._id)] }
      });

      expect(response.code, JSON.stringify(response)).toBe(200);
      if (managed) expect(s3FileDeleteMQService.addJob).not.toHaveBeenCalled();
      else
        expect(s3FileDeleteMQService.addJob).toHaveBeenCalledWith(
          expect.objectContaining({
            bucketName: S3Buckets.private,
            keys: [ownFileId],
            dedupeId: expect.any(String)
          })
        );
    }
  );

  it('deletes S3 images owned by the image collection and excludes foreign images', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId
    });
    const imgCollection = await createCollectionDoc({
      name: 'images-collection',
      type: DatasetCollectionTypeEnum.images,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      datasetId: dataset._id
    });

    const ownImageId = `dataset/${dataset._id}/valid-image.png`;
    const foreignImageId = 'dataset/507f1f77bcf86cd799439099/foreign-image.png';

    await MongoDatasetData.create([
      {
        teamId: users.owner.teamId,
        datasetId: dataset._id,
        collectionId: imgCollection._id,
        q: 'own',
        imageId: ownImageId,
        chunkIndex: 0,
        indexes: [],
        tmbId: member.tmbId
      },
      {
        teamId: users.owner.teamId,
        datasetId: dataset._id,
        collectionId: imgCollection._id,
        q: 'foreign',
        imageId: foreignImageId,
        chunkIndex: 1,
        indexes: [],
        tmbId: member.tmbId
      }
    ]);

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(imgCollection._id)] }
    });

    expect(response.code, JSON.stringify(response)).toBe(200);
    // 仅删除自有 dataset 的 imageId，排除外库 key
    expect(s3FileDeleteMQService.addJob).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketName: S3Buckets.private,
        keys: [ownImageId],
        dedupeId: expect.any(String)
      })
    );
  });

  it('deletes the collection when the caller is the collection owner (permission enabled)', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId,
      collectionPermissionEnabled: true
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.collection,
      teamId: users.owner.teamId,
      resourceId: String(collection._id),
      tmbId: member.tmbId,
      permission: OwnerRoleVal
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(collection._id)] }
    });

    expect(response.code, JSON.stringify(response)).toBe(200);
    await expect(findCollectionById(collection._id)).resolves.toBeNull();
    // 删除只作用于集合同身，dataset 保留
    await expect(
      injectRepo(DatasetRepoToken).findById({ id: dataset._id })
    ).resolves.not.toBeNull();
  });

  it('deletes the collection when the caller is the collection owner (permission disabled)', async () => {
    const users = await getFakeUsers(2);
    const datasetOwner = users.members[0];
    const collectionOwner = users.members[1];
    const { collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: datasetOwner.tmbId,
      collectionTmbId: collectionOwner.tmbId
    });
    // 关闭态无 collection ACL 行：owner 由 collection.tmbId 命中产生，仅需 dataset read 门槛
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: users.owner.teamId,
      resourceId: String(collection.datasetId),
      tmbId: collectionOwner.tmbId,
      permission: ReadRoleVal
    });

    const response = await Call(deleteHandler, {
      auth: collectionOwner,
      body: { collectionIds: [String(collection._id)] }
    });

    expect(response.code, JSON.stringify(response)).toBe(200);
    await expect(findCollectionById(collection._id)).resolves.toBeNull();
  });

  it('rejects a manage collaborator even though manage implies write', async () => {
    const users = await getFakeUsers(2);
    const collectionOwner = users.members[0];
    const collaborator = users.members[1];
    const { collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: collectionOwner.tmbId,
      collectionTmbId: collectionOwner.tmbId,
      collectionPermissionEnabled: true
    });
    await insertResourcePermissionDocs([
      // 协作者必须先通过 dataset read 门槛，才能进入 collection 级权限校验
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: String(collection.datasetId),
        tmbId: collaborator.tmbId,
        permission: ReadRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: users.owner.teamId,
        resourceId: String(collection._id),
        tmbId: collaborator.tmbId,
        permission: ManageRoleVal
      }
    ]);

    const response = await Call(deleteHandler, {
      auth: collaborator,
      body: { collectionIds: [String(collection._id)] }
    });

    expect(response.code).not.toBe(200);
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
  });

  it('rejects the dataset owner when the collection belongs to another member', async () => {
    const users = await getFakeUsers(2);
    const datasetOwner = users.members[0];
    const collectionOwner = users.members[1];
    const { collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: datasetOwner.tmbId,
      collectionTmbId: collectionOwner.tmbId
    });

    const response = await Call(deleteHandler, {
      auth: datasetOwner,
      body: { collectionIds: [String(collection._id)] }
    });

    // 关闭态 dataset owner 的 role 被 cap 为 manage，不得透传为 collection owner
    expect(response.code).not.toBe(200);
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
  });
});

describe('delete collection by body locating mode', () => {
  beforeEach(() => {
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
  });
  afterEach(() => {
    resetDalRepoOverrides(datasetCollectionRepoOverrides);
    vi.restoreAllMocks();
  });

  const fixture = async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId
    });
    const child = await createCollectionDoc({
      name: 'child',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      datasetId: dataset._id,
      parentId: collection._id
    });
    return { member, dataset, collection, child };
  };

  it('deletes a single collection and its subtree by body.id', async () => {
    const { member, collection, child } = await fixture();

    const response = await Call(deleteHandler, {
      auth: member,
      body: { id: String(collection._id) }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(collection._id)).resolves.toBeNull();
    await expect(findCollectionById(child._id)).resolves.toBeNull();
  });

  it.each([undefined, {}])(
    'still deletes by the deprecated query.id with body %j',
    async (body) => {
      const { member, collection, child } = await fixture();

      // Call 默认将缺失 body 补成 {}，此处显式透传以覆盖真实的 undefined 请求体。
      const response = await Call((req, res) => deleteHandler({ ...req, body }, res), {
        auth: member,
        query: { id: String(collection._id) }
      });

      expect(response.code).toBe(200);
      await expect(findCollectionById(collection._id)).resolves.toBeNull();
      await expect(findCollectionById(child._id)).resolves.toBeNull();
    }
  );

  it.each(['id', 'collectionIds', 'apiFileIds'] as const)(
    'keeps query.id priority over the valid body %s branch',
    async (mode) => {
      const { member, dataset, collection } = await fixture();
      const other = await createCollectionDoc({
        name: 'kept',
        type: DatasetCollectionTypeEnum.apiFile,
        teamId: String(member.teamId),
        tmbId: String(member.tmbId),
        datasetId: dataset._id,
        apiFileId: 'external-kept'
      });
      const body = (() => {
        if (mode === 'id') return { id: String(other._id) };
        if (mode === 'collectionIds') return { collectionIds: [String(other._id)] };
        return { datasetId: String(dataset._id), apiFileIds: ['external-kept'] };
      })();

      const response = await Call(deleteHandler, {
        auth: member,
        query: { id: String(collection._id) },
        body
      });

      expect(response.code).toBe(200);
      await expect(findCollectionById(collection._id)).resolves.toBeNull();
      await expect(findCollectionById(other._id)).resolves.not.toBeNull();
    }
  );

  it.each([null, { collectionIds: 123 }, { apiFileIds: ['external'] }, { unexpected: true }])(
    'rejects an invalid body even with a valid query.id: %j',
    async (body) => {
      const { member, collection, child } = await fixture();

      const response = await Call(deleteHandler, {
        auth: member,
        query: { id: String(collection._id) },
        body
      });

      expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
      await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
      await expect(findCollectionById(child._id)).resolves.not.toBeNull();
    }
  );

  it.each([undefined, {}])('rejects missing locating fields with body %j', async (body) => {
    const { member, collection, child } = await fixture();

    const response = await Call((req, res) => deleteHandler({ ...req, body }, res), {
      auth: member
    });

    expect(response.code).not.toBe(200);
    expect(response.error).toBe(CommonErrEnum.missingParams);
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
    await expect(findCollectionById(child._id)).resolves.not.toBeNull();
  });

  it.each([
    [
      'mixed complete branches',
      ({ collectionId, otherId }: any) => ({
        id: collectionId,
        collectionIds: [otherId]
      })
    ],
    [
      'complete external branch mixed with collectionIds',
      ({ collectionId, externalFileId }: any) => ({
        collectionIds: [collectionId],
        datasetId: '68ad85a7463006c963799a05',
        apiFileIds: [externalFileId]
      })
    ],
    [
      'incomplete external params mixed with collectionIds',
      ({ collectionId }: any) => ({
        collectionIds: [collectionId],
        apiFileIds: ['external-doc']
      })
    ]
  ])('rejects locating params %s before deleting anything', async (_, buildBody) => {
    const { member, dataset, collection, child } = await fixture();
    const other = await createCollectionDoc({
      name: 'other',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(member.teamId),
      tmbId: String(member.tmbId),
      datasetId: dataset._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: buildBody({
        collectionId: String(collection._id),
        otherId: String(other._id),
        externalFileId: 'external-doc'
      })
    });

    // 拒绝必须发生在任何数据变更前：两个集合和子文档都保留
    expect(response.code).not.toBe(200);
    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
    await expect(findCollectionById(child._id)).resolves.not.toBeNull();
    await expect(findCollectionById(other._id)).resolves.not.toBeNull();
  });
});

describe('delete collection by apiFileId', () => {
  beforeEach(() => {
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
  });
  afterEach(() => {
    resetDalRepoOverrides(datasetCollectionRepoOverrides);
    vi.restoreAllMocks();
  });

  const fixture = async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId
    });
    const createCollection = (
      data: Omit<
        CreateDatasetCollectionWriteInput,
        'teamId' | 'tmbId' | 'datasetId' | 'nameSortKey'
      >
    ) =>
      createCollectionDoc({
        teamId: String(users.owner.teamId),
        tmbId: String(member.tmbId),
        datasetId: dataset._id,
        ...data
      });
    return { member, dataset, collection, createCollection };
  };

  /**
   * 按真实导入布局写入集合：带子文档的文件产出「派生目录 + 正文」两条记录，
   * 子文档挂在目录下，目录带 apiFileSourceId 来源标记（与 createApiFileFolders 一致）。
   */
  const insertApiFileLayout = async ({
    teamId,
    tmbId,
    bodyTmbId,
    datasetId,
    fileId,
    childId,
    skipApiFileIds = []
  }: {
    teamId: string;
    tmbId: string;
    /** 正文单独转给其他成员，用于验证目录 owner 仍可按外部 ID 清理整棵树。 */
    bodyTmbId?: string;
    datasetId: string;
    fileId: string;
    childId: string;
    skipApiFileIds?: string[];
  }) => {
    const records = buildApiFileRecords([
      {
        serverId: fileId,
        serverParentId: null,
        dirId: toApiFileDirId(fileId, 'file'),
        type: 'file',
        name: fileId,
        depth: 0,
        hasChild: true
      },
      {
        serverId: childId,
        serverParentId: fileId,
        dirId: toApiFileDirId(childId, 'file'),
        type: 'file',
        name: childId,
        depth: 1,
        hasChild: false
      }
    ]);
    const idByApiFileId = new Map<string, string>();
    for (const record of records) {
      if (skipApiFileIds.includes(record.apiFileId)) continue;
      const created = await createCollectionDoc({
        name: record.name,
        type:
          record.type === 'folder'
            ? DatasetCollectionTypeEnum.folder
            : DatasetCollectionTypeEnum.apiFile,
        teamId: String(teamId),
        tmbId: String(record.type === 'folder' ? tmbId : (bodyTmbId ?? tmbId)),
        datasetId: String(datasetId),
        apiFileId: record.apiFileId,
        apiFileParentId: record.apiFileParentId ?? undefined,
        parentId: record.parentDirId ? idByApiFileId.get(record.parentDirId)! : null,
        ...(record.type === 'folder' ? { metadata: { apiFileSourceId: record.sourceId } } : {})
      });
      idByApiFileId.set(record.apiFileId, String(created._id));
    }
    return { records, idByApiFileId };
  };

  it('deletes the matched node and its subtree, keeping unrelated collections', async () => {
    const { member, dataset, createCollection } = await fixture();
    const folder = await createCollection({
      name: 'api-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'api-folder-1'
    });
    const child = await createCollection({
      name: 'api-child',
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: folder._id,
      apiFileId: 'api-child-1'
    });
    const untouched = await createCollection({
      name: 'kept',
      type: DatasetCollectionTypeEnum.folder
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['api-folder-1'] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(folder._id)).resolves.toBeNull();
    await expect(findCollectionById(child._id)).resolves.toBeNull();
    await expect(findCollectionById(untouched._id)).resolves.not.toBeNull();
  });

  it('rejects when none of the apiFileIds match', async () => {
    const { member, dataset, collection } = await fixture();

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['missing'] }
    });

    expect(response.code).not.toBe(200);
    expect(response.error).toBe(DatasetErrEnum.unExistCollection);
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
  });

  it('only deletes within the given dataset', async () => {
    const { member, dataset, collection } = await fixture();
    const otherDataset = await createDatasetWithCollection({
      teamId: member.teamId,
      datasetTmbId: member.tmbId,
      collectionTmbId: member.tmbId
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(collection._id) },
        { $set: { apiFileId: 'shared-file' } }
      );
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(otherDataset.collection._id) },
        { $set: { apiFileId: 'shared-file' } }
      );

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['shared-file'] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(collection._id)).resolves.toBeNull();
    await expect(findCollectionById(otherDataset.collection._id)).resolves.not.toBeNull();
  });

  it('deletes the derived folder and child documents of a file with children', async () => {
    const { member, dataset } = await fixture();
    await insertApiFileLayout({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetId: String(dataset._id),
      fileId: 'doc',
      childId: 'child'
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['doc'] }
    });

    expect(response.code).toBe(200);
    const remaining = await connectionMongo.connection
      .db!.collection('dataset_collections')
      .find({
        datasetId: new Types.ObjectId(dataset._id),
        apiFileId: { $in: ['doc', 'doc#dir', 'child'] }
      })
      .toArray();
    expect(remaining).toHaveLength(0);
  });

  it('deletes the derived folder even when the body was never persisted', async () => {
    const { member, dataset } = await fixture();
    const { idByApiFileId } = await insertApiFileLayout({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetId: String(dataset._id),
      fileId: 'doc',
      childId: 'child',
      skipApiFileIds: ['doc']
    });
    expect(idByApiFileId.has('doc')).toBe(false);

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['doc'] }
    });

    expect(response.code).toBe(200);
    expect(
      await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
        datasetId: new Types.ObjectId(dataset._id),
        apiFileId: { $in: ['doc#dir', 'child'] }
      })
    ).toBe(0);
  });

  it('deletes the whole tree by apiFileId when the body was transferred to another member', async () => {
    const users = await getFakeUsers(2);
    const dirOwner = users.members[0];
    const bodyOwner = users.members[1];
    const { dataset } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: dirOwner.tmbId,
      collectionTmbId: dirOwner.tmbId
    });
    await insertApiFileLayout({
      teamId: users.owner.teamId,
      tmbId: dirOwner.tmbId,
      bodyTmbId: bodyOwner.tmbId,
      datasetId: String(dataset._id),
      fileId: 'doc',
      childId: 'child'
    });

    const response = await Call(deleteHandler, {
      auth: dirOwner,
      body: { datasetId: String(dataset._id), apiFileIds: ['doc'] }
    });

    expect(response.code).toBe(200);
    expect(
      await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
        datasetId: new Types.ObjectId(dataset._id),
        apiFileId: { $in: ['doc', 'doc#dir', 'child'] }
      })
    ).toBe(0);
  });

  it('rejects a caller who owns only the body but not its directory', async () => {
    const users = await getFakeUsers(2);
    const dirOwner = users.members[0];
    const bodyOwner = users.members[1];
    const { dataset } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: dirOwner.tmbId,
      collectionTmbId: dirOwner.tmbId
    });
    await insertApiFileLayout({
      teamId: users.owner.teamId,
      tmbId: dirOwner.tmbId,
      bodyTmbId: bodyOwner.tmbId,
      datasetId: String(dataset._id),
      fileId: 'doc',
      childId: 'child'
    });
    // 正文 owner 需要 dataset read 才能走到集合级 owner 校验
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: users.owner.teamId,
      resourceId: String(dataset._id),
      tmbId: bodyOwner.tmbId,
      permission: ReadRoleVal
    });

    const response = await Call(deleteHandler, {
      auth: bodyOwner,
      body: { datasetId: String(dataset._id), apiFileIds: ['doc'] }
    });

    expect(response.code).not.toBe(200);
    expect(
      await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
        datasetId: new Types.ObjectId(dataset._id),
        apiFileId: { $in: ['doc', 'doc#dir', 'child'] }
      })
    ).toBe(3);
  });

  it('batches ancestor reads by depth and deletes both subtrees through inner folders', async () => {
    const users = await getFakeUsers(2);
    const dirOwner = users.members[0];
    const bodyOwner = users.members[1];
    const { dataset } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: dirOwner.tmbId,
      collectionTmbId: dirOwner.tmbId
    });
    const subtreeIds: string[] = [];
    for (const fileId of ['first', 'second']) {
      const { idByApiFileId } = await insertApiFileLayout({
        teamId: users.owner.teamId,
        tmbId: dirOwner.tmbId,
        bodyTmbId: bodyOwner.tmbId,
        datasetId: String(dataset._id),
        fileId,
        childId: `${fileId}-child`
      });
      subtreeIds.push(...idByApiFileId.values());
      // 两棵子树各插入两层无外部身份的目录，正文 owner 与目录 owner 不同。
      let parentId = idByApiFileId.get(`${fileId}#dir`)!;
      for (let depth = 0; depth < 2; depth++) {
        const innerFolder = await createCollectionDoc({
          name: `${fileId}-inner-${depth}`,
          type: DatasetCollectionTypeEnum.folder,
          teamId: String(users.owner.teamId),
          tmbId: String(dirOwner.tmbId),
          datasetId: dataset._id,
          parentId
        });
        parentId = String(innerFolder._id);
        subtreeIds.push(parentId);
      }
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(idByApiFileId.get(fileId)!) },
          { $set: { parentId: new Types.ObjectId(parentId) } }
        );
    }

    const realListIdAndParentByIds = injectRepo(DatasetCollectionRepoToken).listIdAndParentByIds;
    const listIdAndParentSpy = vi.fn(realListIdAndParentByIds);
    datasetCollectionRepoOverrides.listIdAndParentByIds = listIdAndParentSpy;
    try {
      const response = await Call(deleteHandler, {
        auth: dirOwner,
        body: { datasetId: String(dataset._id), apiFileIds: ['first', 'second'] }
      });

      expect(response.code).toBe(200);
      // 性能约束：四个待补齐目录只需两轮读取，每层一次，查询轮次不随目标数增长。
      expect(listIdAndParentSpy).toHaveBeenCalledTimes(2);
      await expect(
        connectionMongo.connection
          .db!.collection('dataset_collections')
          .countDocuments({ _id: { $in: subtreeIds.map((id) => new Types.ObjectId(id)) } })
      ).resolves.toBe(0);
    } finally {
      resetDalRepoOverrides(datasetCollectionRepoOverrides);
    }
  });

  it('keeps independent delete roots when an unmatched parent is missing', async () => {
    const { member, dataset, collection, createCollection } = await fixture();
    const orphan = await createCollection({
      name: 'orphan',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'orphan',
      parentId: '507f1f77bcf86cd799439099'
    });
    const root = await createCollection({
      name: 'independent',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'independent'
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), apiFileIds: ['orphan', 'independent'] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(orphan._id)).resolves.toBeNull();
    await expect(findCollectionById(root._id)).resolves.toBeNull();
    await expect(findCollectionById(collection._id)).resolves.not.toBeNull();
  });

  it('still requires owner when the body was moved outside the derived folder', async () => {
    const users = await getFakeUsers(2);
    const dirOwner = users.members[0];
    const bodyOwner = users.members[1];
    const { dataset } = await createDatasetWithCollection({
      teamId: users.owner.teamId,
      datasetTmbId: dirOwner.tmbId,
      collectionTmbId: dirOwner.tmbId
    });
    const { idByApiFileId } = await insertApiFileLayout({
      teamId: users.owner.teamId,
      tmbId: dirOwner.tmbId,
      bodyTmbId: bodyOwner.tmbId,
      datasetId: String(dataset._id),
      fileId: 'doc',
      childId: 'child'
    });
    // 正文移到派生目录之外：不再由命中目录的子树覆盖，必须独立鉴权
    const outsideFolder = await createCollectionDoc({
      name: 'outside',
      type: DatasetCollectionTypeEnum.folder,
      teamId: String(users.owner.teamId),
      tmbId: String(dirOwner.tmbId),
      datasetId: dataset._id
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(idByApiFileId.get('doc')!) },
        { $set: { parentId: new Types.ObjectId(outsideFolder._id) } }
      );

    const response = await Call(deleteHandler, {
      auth: dirOwner,
      body: { datasetId: String(dataset._id), apiFileIds: ['doc'] }
    });

    expect(response.code).not.toBe(200);
    expect(
      await connectionMongo.connection.db!.collection('dataset_collections').countDocuments({
        datasetId: new Types.ObjectId(dataset._id),
        apiFileId: { $in: ['doc', 'doc#dir', 'child'] }
      })
    ).toBe(3);
  });

  it('rejects unpaired external ids', async () => {
    const { member, dataset } = await fixture();

    const response = await Call(deleteHandler, {
      auth: member,
      body: { datasetId: String(dataset._id) }
    });

    expect(response.code).not.toBe(200);
    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
  });

  it('flips parent folder syncChildren and Dataset.syncAll to false when deleting a child API collection', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const folder = await createCollection({
      name: 'api-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'dir-1',
      syncChildren: true
    });
    const child = await createCollection({
      name: 'child-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-1',
      apiFileParentId: 'dir-1',
      parentId: folder._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(child._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(child._id)).resolves.toBeNull();
    expect((await findCollectionById(folder._id))?.syncChildren).toBe(false);
    // 任意层级的 API 节点删除都会先关闭知识库级全量同步总开关
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('flips Dataset.syncAll to false when deleting a root-level API collection', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const rootFile = await createCollection({
      name: 'root-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'root-doc-1'
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(rootFile._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(rootFile._id)).resolves.toBeNull();
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('does not flip syncAll or parent syncChildren when deleting non-API collections', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const apiFolder = await createCollection({
      name: 'api-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'dir-keep',
      syncChildren: true
    });
    const manualFile = await createCollection({
      name: 'manual-file',
      type: DatasetCollectionTypeEnum.file,
      parentId: apiFolder._id
    });
    const rootManualFile = await createCollection({
      name: 'root-manual-file',
      type: DatasetCollectionTypeEnum.file
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(manualFile._id), String(rootManualFile._id)] }
    });

    expect(response.code).toBe(200);
    expect((await findCollectionById(apiFolder._id))?.syncChildren).toBe(true);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(true);
  });

  it('retains derived docA#dir folder with syncChildren=false when deleting its children', async () => {
    const { member, createCollection } = await fixture();
    const derivedDir = await createCollection({
      name: 'docA',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'docA#dir',
      syncChildren: true,
      metadata: { apiFileSourceId: 'docA' }
    });
    const body = await createCollection({
      name: 'docA',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'docA',
      parentId: derivedDir._id
    });
    const subDoc = await createCollection({
      name: 'sub',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'sub-1',
      apiFileParentId: 'docA',
      parentId: derivedDir._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(subDoc._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(subDoc._id)).resolves.toBeNull();
    const savedDir = await findCollectionById(derivedDir._id);
    expect(savedDir?.syncChildren).toBe(false);
    expect(String((await findCollectionById(body._id))?.parentId)).toBe(String(derivedDir._id));
  });

  it('pauses remote source API parent folder when deleting an API file moved into a manual folder', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const remoteParent = await createCollection({
      name: 'remote-dir',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir-id',
      syncChildren: true
    });
    const manualFolder = await createCollection({
      name: 'manual-dir',
      type: DatasetCollectionTypeEnum.folder
    });
    const movedFile = await createCollection({
      name: 'moved-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-1',
      apiFileParentId: 'remote-dir-id',
      parentId: manualFolder._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(movedFile._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(movedFile._id)).resolves.toBeNull();
    expect((await findCollectionById(remoteParent._id))?.syncChildren).toBe(false);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('pauses derived doc#dir folder when deleting its body moved into a manual folder', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const derivedDir = await createCollection({
      name: 'docB',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'docB#dir',
      syncChildren: true,
      metadata: { apiFileSourceId: 'docB' }
    });
    const manualFolder = await createCollection({
      name: 'manual-dir',
      type: DatasetCollectionTypeEnum.folder
    });
    const movedBody = await createCollection({
      name: 'docB',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'docB',
      parentId: manualFolder._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(movedBody._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(movedBody._id)).resolves.toBeNull();
    expect((await findCollectionById(derivedDir._id))?.syncChildren).toBe(false);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('pauses remote source folder and syncAll when deleting an entire manual folder containing moved API files', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const remoteParent = await createCollection({
      name: 'remote-dir',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir-id',
      syncChildren: true
    });
    const manualFolder = await createCollection({
      name: 'manual-dir',
      type: DatasetCollectionTypeEnum.folder
    });
    const movedFile = await createCollection({
      name: 'moved-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-1',
      apiFileParentId: 'remote-dir-id',
      parentId: manualFolder._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(manualFolder._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(manualFolder._id)).resolves.toBeNull();
    await expect(findCollectionById(movedFile._id)).resolves.toBeNull();
    expect((await findCollectionById(remoteParent._id))?.syncChildren).toBe(false);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('pauses only derived doc#dir without pausing outer parent when deleting body inside outer/doc#dir', async () => {
    const { member, dataset, createCollection } = await fixture();
    await injectRepo(DatasetRepoToken).markSyncAllEnabled({ datasetId: dataset._id });
    const outer = await createCollection({
      name: 'outer',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'outer-id',
      syncChildren: true
    });
    const derivedDir = await createCollection({
      name: 'docC',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'docC#dir',
      apiFileParentId: 'outer-id',
      parentId: outer._id,
      syncChildren: true,
      metadata: { apiFileSourceId: 'docC' }
    });
    const body = await createCollection({
      name: 'docC',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'docC',
      apiFileParentId: 'outer-id',
      parentId: derivedDir._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(body._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(body._id)).resolves.toBeNull();
    expect((await findCollectionById(derivedDir._id))?.syncChildren).toBe(false);
    expect((await findCollectionById(outer._id))?.syncChildren).toBe(true);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });

  it('cleans legacy SYSTEM_ROOT sentinel and reparents surviving children when deleting an API file', async () => {
    const { member, dataset, createCollection } = await fixture();
    const sentinel = await createCollection({
      name: 'ROOT_FOLDER',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'SYSTEM_ROOT'
    });
    const deletedDoc = await createCollection({
      name: 'deleted-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-del',
      apiFileParentId: 'SYSTEM_ROOT',
      parentId: sentinel._id
    });
    const survivingDoc = await createCollection({
      name: 'surviving-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-keep',
      apiFileParentId: 'SYSTEM_ROOT',
      parentId: sentinel._id
    });

    const response = await Call(deleteHandler, {
      auth: member,
      body: { collectionIds: [String(deletedDoc._id)] }
    });

    expect(response.code).toBe(200);
    await expect(findCollectionById(deletedDoc._id)).resolves.toBeNull();
    await expect(findCollectionById(sentinel._id)).resolves.toBeNull();
    const savedSurviving = await findCollectionById(survivingDoc._id);
    expect(savedSurviving?.parentId).toBeNull();
    expect(savedSurviving?.apiFileParentId).toBeUndefined();
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.syncAll).toBe(false);
  });
});
