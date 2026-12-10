import listHandler from '@/pages/api/core/dataset/collection/listV2';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import type { CreateDatasetCollectionWriteInput } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import pathsHandler from '@/pages/api/core/dataset/collection/paths';
import detailHandler from '@/pages/api/core/dataset/collection/detail';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

const createCollectionDoc = async (
  item: Omit<CreateDatasetCollectionWriteInput, 'nameSortKey'>
) => {
  const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [{ ...item, nameSortKey: buildDatasetCollectionNameSortKey(item.name) }]
  });
  return created;
};

describe('collection listV2 permission', () => {
  it('returns owner permission for the team owner on a collection owned by another member', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'team-owner-list-permission',
        teamId: String(users.owner.teamId),
        tmbId: String(member.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const collection = await createCollectionDoc({
      name: 'owned-by-member',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      datasetId: dataset._id
    });

    const response = await Call(listHandler, {
      auth: users.owner,
      body: {
        datasetId: dataset._id,
        pageSize: 10,
        offset: 0,
        filterTags: []
      }
    });

    expect(response.code).toBe(200);
    // 列表返回权限必须与详情鉴权一致：团队 owner 短路为 owner，不能 cap 到 manage
    expect(
      response.data.list.find((item) => String(item._id) === String(collection._id))?.permission
    ).toMatchObject({
      role: OwnerRoleVal,
      hasManagePer: true
    });
  });

  it('does not mark the creator as owner under permission sync', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'permission-sync-list',
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    const collection = await createCollectionDoc({
      name: 'owned-by-member',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(member.tmbId),
      datasetId: dataset._id
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: dataset._id,
        tmbId: member.tmbId,
        permission: ReadPermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: users.owner.teamId,
        resourceId: collection._id,
        tmbId: member.tmbId,
        permission: ReadPermissionVal
      }
    ]);

    const response = await Call(listHandler, {
      auth: member,
      body: { datasetId: dataset._id, pageSize: 10, offset: 0 }
    });

    expect(response.code).toBe(200);
    // 托管模式下创建者身份不是授权来源：只有 ACL 里的 read
    expect(
      response.data.list.find((item) => String(item._id) === String(collection._id))?.permission
    ).toMatchObject({
      isOwner: false,
      hasReadPer: true,
      hasManagePer: false
    });
  });
  it('short-circuits for a root user outside the dataset team', async () => {
    const users = await getFakeUsers(1);
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'root-list-permission',
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const collection = await createCollectionDoc({
      name: 'no-acl-for-root',
      type: DatasetCollectionTypeEnum.file,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id
    });

    const response = await Call(listHandler, {
      auth: root,
      body: { datasetId: dataset._id, pageSize: 10, offset: 0 }
    });

    // 与 authDatasetCollection 一致：root 不依赖团队归属，列表不能把整库过滤成空
    expect(response.code).toBe(200);
    expect(
      response.data.list.find((item) => String(item._id) === String(collection._id))?.permission
    ).toMatchObject({ role: OwnerRoleVal, isOwner: true });
  });
});

describe('collection listV2 navigation folders', () => {
  /** 构造：成员只对 root/folder/file 中的 file 有读权限，目录本身没有任何权限。 */
  const setup = async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'collection-navigation',
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const create = (
      name: string,
      type: DatasetCollectionTypeEnum,
      parentId: string | null,
      extra: Partial<
        Omit<
          CreateDatasetCollectionWriteInput,
          'name' | 'nameSortKey' | 'type' | 'parentId' | 'teamId' | 'tmbId' | 'datasetId'
        >
      > = {}
    ) =>
      createCollectionDoc({
        name,
        type,
        parentId,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        datasetId: dataset._id,
        ...extra
      });
    const folder = await create('folder', DatasetCollectionTypeEnum.folder, null, {
      apiFileId: 'remote-folder-id',
      syncChildren: false
    });
    const emptyFolder = await create('empty', DatasetCollectionTypeEnum.folder, null);
    const file = await create('file', DatasetCollectionTypeEnum.file, String(folder._id));
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: users.owner.teamId,
      resourceId: dataset._id,
      tmbId: member.tmbId,
      permission: ReadPermissionVal
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.collection,
      teamId: users.owner.teamId,
      resourceId: file._id,
      tmbId: member.tmbId,
      permission: ReadPermissionVal
    });
    return { member, dataset, folder, emptyFolder, file };
  };

  it.each([false, true])(
    'lists folders that lead to readable collections as navigation-only (simple=%s) and omits api sync metadata',
    async (simple) => {
      const { member, dataset, folder, emptyFolder } = await setup();

      const response = await Call(listHandler, {
        auth: member,
        body: { datasetId: dataset._id, pageSize: 10, offset: 0, simple }
      });

      expect(response.code).toBe(200);
      const ids = response.data.list.map((item) => String(item._id));
      expect(ids).toContain(String(folder._id));
      expect(ids).not.toContain(String(emptyFolder._id));
      const item = response.data.list.find((entry) => String(entry._id) === String(folder._id));
      expect(item?.folderAccessMode).toBe('navigate');
      expect(item?.permission.hasReadPer).toBe(false);
      expect(item?.apiFileId).toBeUndefined();
      expect(item?.syncChildren).toBeUndefined();
    }
  );

  it('allows browsing into a navigation-only folder and lists its readable children', async () => {
    const { member, dataset, folder, file } = await setup();

    const response = await Call(listHandler, {
      auth: member,
      body: { datasetId: dataset._id, parentId: String(folder._id), pageSize: 10, offset: 0 }
    });

    expect(response.code).toBe(200);
    expect(response.data.list.map((item) => String(item._id))).toEqual([String(file._id)]);
  });

  it('rejects browsing into a folder without readable descendants', async () => {
    const { member, dataset, emptyFolder } = await setup();

    const response = await Call(listHandler, {
      auth: member,
      body: { datasetId: dataset._id, parentId: String(emptyFolder._id), pageSize: 10, offset: 0 }
    });

    expect(response.code).toBe(500);
  });

  it('marks the current path item as navigate but still rejects the folder detail', async () => {
    const { member, folder } = await setup();

    const paths = await Call(pathsHandler, {
      auth: member,
      query: { sourceId: String(folder._id) }
    });
    expect(paths.code).toBe(200);
    expect(paths.data).toEqual([
      { parentId: String(folder._id), parentName: 'folder', folderAccessMode: 'navigate' }
    ]);

    const detail = await Call(detailHandler, {
      auth: member,
      query: { id: String(folder._id) }
    });
    expect(detail.code).toBe(500);
  });
});

describe('collection listV2 sort', () => {
  const createFixture = async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'collection-sort',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const createCollection = (
      name: string,
      extra: Partial<
        Omit<
          CreateDatasetCollectionWriteInput,
          'name' | 'nameSortKey' | 'type' | 'teamId' | 'tmbId' | 'datasetId'
        >
      > = {}
    ) =>
      createCollectionDoc({
        name,
        type: DatasetCollectionTypeEnum.file,
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: dataset._id,
        ...extra
      });
    const list = async (body: Record<string, unknown>) => {
      const response = await Call(listHandler, {
        auth: root,
        body: { datasetId: dataset._id, pageSize: 10, offset: 0, ...body }
      });
      expect(response.code).toBe(200);
      return response.data.list as Array<{ _id: string; name: string }>;
    };

    return { root, dataset, createCollection, list };
  };

  it('sorts by name/createTime/updateTime, and defaults to updateTime desc', async () => {
    const { createCollection, list } = await createFixture();
    await createCollection('banana', {
      createTime: new Date('2026-01-02T00:00:00Z'),
      updateTime: new Date('2026-01-03T00:00:00Z')
    });
    await createCollection('Apple', {
      createTime: new Date('2026-01-01T00:00:00Z'),
      updateTime: new Date('2026-01-04T00:00:00Z')
    });
    await createCollection('cherry', {
      createTime: new Date('2026-01-03T00:00:00Z'),
      updateTime: new Date('2026-01-02T00:00:00Z')
    });

    const names = async (body: Record<string, unknown> = {}) =>
      (await list(body)).map((item) => item.name);

    expect(await names({ sortBy: 'name', sortOrder: 'asc' })).toEqual([
      'Apple',
      'banana',
      'cherry'
    ]);
    expect(await names({ sortBy: 'name', sortOrder: 'desc' })).toEqual([
      'cherry',
      'banana',
      'Apple'
    ]);
    expect(await names({ sortBy: 'createTime', sortOrder: 'asc' })).toEqual([
      'Apple',
      'banana',
      'cherry'
    ]);
    expect(await names({ sortBy: 'createTime', sortOrder: 'desc' })).toEqual([
      'cherry',
      'banana',
      'Apple'
    ]);
    expect(await names({ sortBy: 'updateTime', sortOrder: 'asc' })).toEqual([
      'cherry',
      'banana',
      'Apple'
    ]);
    // 默认 updateTime desc
    expect(await names()).toEqual(['Apple', 'banana', 'cherry']);
  });

  it('sorts Chinese, English, digits, and symbols by pinyin (normal mode) in asc and strict-reverse desc, and reflects renames', async () => {
    const { root, createCollection, list } = await createFixture();
    const renamedDoc = await createCollection('资料库');
    await createCollection('Apple.pdf');
    await createCollection('安全规范');
    await createCollection('单据管理');
    await createCollection('Doc.md');
    await createCollection('2号文件');
    await createCollection('#符号文件');

    const expectedAsc = [
      '安全规范',
      'Apple.pdf',
      '单据管理',
      'Doc.md',
      '资料库',
      '2号文件',
      '#符号文件'
    ];
    expect((await list({ sortBy: 'name', sortOrder: 'asc' })).map((item) => item.name)).toEqual(
      expectedAsc
    );
    expect((await list({ sortBy: 'name', sortOrder: 'desc' })).map((item) => item.name)).toEqual(
      [...expectedAsc].reverse()
    );

    // 改名后 nameSortKey 自动同步，排序立即更新
    await injectRepo(DatasetCollectionRepoToken).updateMetadataById({
      id: renamedDoc._id,
      name: '阿凡达',
      nameSortKey: buildDatasetCollectionNameSortKey('阿凡达')
    });
    expect((await list({ sortBy: 'name', sortOrder: 'asc' })).map((item) => item.name)[0]).toBe(
      '阿凡达'
    );

    // 公开详情接口不得透出内部排序键 nameSortKey
    const detailResponse = await Call(detailHandler, {
      auth: root,
      query: { id: String(renamedDoc._id) }
    });
    expect(detailResponse.code).toBe(200);
    expect(detailResponse.data).not.toHaveProperty('nameSortKey');
  });

  it('falls back to lower(name) sorting while unmigrated collections exist in the folder', async () => {
    const { root, dataset, createCollection, list } = await createFixture();
    await createCollection('安全规范');
    await createCollection('Apple');

    // 绕过仓储写入缺失 nameSortKey 的存量集合
    await connectionMongo.connection.db!.collection('dataset_collections').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(root.teamId),
      tmbId: new Types.ObjectId(root.tmbId),
      datasetId: new Types.ObjectId(dataset._id),
      parentId: null,
      type: DatasetCollectionTypeEnum.file,
      name: 'beta',
      createTime: new Date(),
      updateTime: new Date()
    });

    const fallbackNames = (await list({ sortBy: 'name', sortOrder: 'asc' })).map(
      (item) => item.name
    );
    expect(fallbackNames).toEqual(['Apple', 'beta', '安全规范']);
  });

  it('supports sorting in simple mode', async () => {
    const { createCollection, list } = await createFixture();
    await createCollection('beta');
    await createCollection('alpha');

    const names = (await list({ simple: true, sortBy: 'name', sortOrder: 'asc' })).map(
      (item) => item.name
    );
    expect(names).toEqual(['alpha', 'beta']);
  });

  it.each([false, true])('keeps equal-name pagination stable (simple=%s)', async (simple) => {
    const { root, dataset, createCollection } = await createFixture();
    const sameNameCollections = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        createCollection(['Apple.txt', 'apple.txt', 'APPLE.txt'][index % 3])
      )
    );
    const first = await createCollection('alpha.txt');
    const last = await createCollection('zulu.txt');
    const ascendingIds = [
      String(first._id),
      ...sameNameCollections.map(({ _id }) => String(_id)).sort(),
      String(last._id)
    ];

    for (const sortOrder of ['asc', 'desc'] as const) {
      const actualIds: string[] = [];
      for (let offset = 0; offset < ascendingIds.length; offset += 2) {
        const response = await Call(listHandler, {
          auth: root,
          body: {
            datasetId: String(dataset._id),
            sortBy: 'name',
            sortOrder,
            simple,
            offset,
            pageSize: 2
          }
        });
        expect(response.code).toBe(200);
        expect(response.data.total).toBe(ascendingIds.length);
        actualIds.push(...response.data.list.map((item: { _id: string }) => String(item._id)));
      }

      // 同时验证主排序、同名记录的固定顺序，以及跨页没有重复或遗漏。
      expect(actualIds).toEqual(sortOrder === 'asc' ? ascendingIds : [...ascendingIds].reverse());
    }
  });

  it('keeps string filter semantics independent from name sorting', async () => {
    const { root, dataset, createCollection } = await createFixture();
    const tagId = '68ad85a7463006c963799a05';
    const upper = await createCollection('upper', { tags: [{ tagId, value: 'A' }] });
    await createCollection('lower', { tags: [{ tagId, value: 'a' }] });

    const request = (body: Record<string, unknown>) =>
      Call(listHandler, {
        auth: root,
        body: {
          datasetId: dataset._id,
          pageSize: 10,
          offset: 0,
          tagFilters: [{ tagId, values: ['A'] }],
          ...body
        }
      });

    // 名称排序不能改变标签的默认（大小写敏感）匹配语义，列表与 total 必须一致。
    for (const body of [
      { sortBy: 'name', sortOrder: 'asc' },
      { sortBy: 'name', simple: true }
    ]) {
      const response = await request(body);
      expect(response.code).toBe(200);
      expect(response.data.total).toBe(1);
      expect(response.data.list.map((item) => String(item._id))).toEqual([String(upper._id)]);
    }
  });

  it('retains collections with legacy nullable tag elements in listV2 and detail responses', async () => {
    const { root, dataset } = await createFixture();
    const tagRepo = injectRepo(DatasetCollectionTagV2RepoToken);
    const validTag = await tagRepo.create({
      teamId: String(root.teamId),
      datasetId: String(dataset._id),
      tag: 'department'
    });
    const nullValueTag = await tagRepo.create({
      teamId: String(root.teamId),
      datasetId: String(dataset._id),
      tag: 'nullable-legacy'
    });

    const colId = new Types.ObjectId();
    await connectionMongo.connection.db!.collection('dataset_collections').insertOne({
      _id: colId,
      teamId: new Types.ObjectId(root.teamId),
      tmbId: new Types.ObjectId(root.tmbId),
      datasetId: new Types.ObjectId(dataset._id),
      parentId: null,
      type: DatasetCollectionTypeEnum.file,
      name: 'legacy-null-tag-doc',
      nameSortKey: buildDatasetCollectionNameSortKey('legacy-null-tag-doc'),
      tags: [
        { tagId: String(validTag._id), value: 'R&D' },
        { tagId: String(nullValueTag._id), value: null },
        null
      ],
      createTime: new Date(),
      updateTime: new Date()
    });

    const listRes = await Call(listHandler, {
      auth: root,
      body: { datasetId: String(dataset._id), pageSize: 10, offset: 0 }
    });
    expect(listRes.code).toBe(200);
    expect(listRes.data.total).toBe(1);
    expect(listRes.data.list).toHaveLength(1);
    expect(listRes.data.list[0]).toMatchObject({
      _id: String(colId),
      tags: [{ tag: 'department', value: 'R&D' }]
    });

    const detailRes = await Call(detailHandler, {
      auth: root,
      query: { id: String(colId) }
    });
    expect(detailRes.code).toBe(200);
    expect(detailRes.data).toMatchObject({
      _id: String(colId),
      tags: [{ tag: 'department', value: 'R&D' }]
    });
  });

  it('keeps search filtering consistent with name sorting', async () => {
    const { root, dataset, createCollection } = await createFixture();
    await createCollection('alpha-file');
    await createCollection('beta-file');
    await createCollection('gamma-file');
    await createCollection('other');

    const response = await Call(listHandler, {
      auth: root,
      body: {
        datasetId: dataset._id,
        searchText: 'file',
        sortBy: 'name',
        sortOrder: 'desc',
        pageSize: 10,
        offset: 0
      }
    });
    expect(response.code).toBe(200);
    expect(response.data.total).toBe(3);
    expect(response.data.list.map((item) => item.name)).toEqual([
      'gamma-file',
      'beta-file',
      'alpha-file'
    ]);
  });

  it('keeps collection permissions consistent with name sorting', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'sort-permission',
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const create = (name: string) =>
      createCollectionDoc({
        name,
        type: DatasetCollectionTypeEnum.file,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        datasetId: dataset._id
      });
    const readable = await create('readable');
    await create('hidden');
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: users.owner.teamId,
        resourceId: dataset._id,
        tmbId: member.tmbId,
        permission: ReadPermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: users.owner.teamId,
        resourceId: readable._id,
        tmbId: member.tmbId,
        permission: ReadPermissionVal
      }
    ]);

    const response = await Call(listHandler, {
      auth: member,
      body: { datasetId: dataset._id, sortBy: 'name', pageSize: 10, offset: 0 }
    });
    expect(response.code).toBe(200);
    expect(response.data.total).toBe(1);
    expect(response.data.list.map((item) => String(item._id))).toEqual([String(readable._id)]);
  });

  it('rejects unsupported sortBy and sortOrder values', async () => {
    const { root, dataset } = await createFixture();

    for (const body of [{ sortBy: 'chunkSize' }, { sortBy: 'dataAmount' }, { sortOrder: 'up' }]) {
      const response = await Call(listHandler, {
        auth: root,
        body: { datasetId: dataset._id, ...body }
      });
      expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
    }
  });

  it('projects apiFileId and syncChildren for API dataset collections', async () => {
    const { root, dataset } = await createFixture();
    const pausedDir = await createCollectionDoc({
      name: 'paused-dir',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir-paused',
      syncChildren: false,
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: dataset._id
    });
    const activeDir = await createCollectionDoc({
      name: 'active-dir',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir-active',
      syncChildren: true,
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: dataset._id
    });

    const response = await Call(listHandler, {
      auth: root,
      body: { datasetId: dataset._id, pageSize: 10, offset: 0 }
    });

    expect(response.code).toBe(200);
    const byId = new Map(response.data.list.map((item) => [String(item._id), item]));
    expect(byId.get(String(pausedDir._id))).toMatchObject({
      apiFileId: 'remote-dir-paused',
      syncChildren: false
    });
    expect(byId.get(String(activeDir._id))).toMatchObject({
      apiFileId: 'remote-dir-active',
      syncChildren: true
    });
  });

  it('transparently hides legacy SYSTEM_ROOT sentinel and exposes its children at root in browse and search', async () => {
    const { root, dataset } = await createFixture();
    await connectionMongo.connection.collection('datasets').updateOne(
      { _id: new Types.ObjectId(dataset._id) },
      {
        $set: {
          type: DatasetTypeEnum.apiDataset,
          apiDatasetServer: {
            apiServer: { baseUrl: 'https://example.com', authorization: 'token' }
          }
        }
      }
    );

    const sentinel = await createCollectionDoc({
      name: 'ROOT_FOLDER',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'SYSTEM_ROOT',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: dataset._id
    });
    const topFolder = await createCollectionDoc({
      name: 'top-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'dir-top',
      apiFileParentId: 'SYSTEM_ROOT',
      parentId: sentinel._id,
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: dataset._id
    });
    const directRootFile = await createCollectionDoc({
      name: 'direct-root-file',
      type: DatasetCollectionTypeEnum.apiFile,
      apiFileId: 'doc-root',
      parentId: null,
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      datasetId: dataset._id
    });

    // 根目录浏览：隐藏 SYSTEM_ROOT，直接展示其子节点与原根级文件，且 parentId 归一化为 null
    const rootRes = await Call(listHandler, {
      auth: root,
      body: { datasetId: dataset._id, pageSize: 10, offset: 0 }
    });
    expect(rootRes.code).toBe(200);
    expect(rootRes.data.total).toBe(2);
    expect(rootRes.data.list.map((item) => String(item._id)).sort()).toEqual(
      [String(topFolder._id), String(directRootFile._id)].sort()
    );
    const listedTopFolder = rootRes.data.list.find(
      (item) => String(item._id) === String(topFolder._id)
    );
    expect(listedTopFolder?.parentId ?? null).toBeNull();

    // 根目录搜索：搜 ROOT_FOLDER 不应命中哨兵
    const searchRes = await Call(listHandler, {
      auth: root,
      body: { datasetId: dataset._id, searchText: 'ROOT_FOLDER', pageSize: 10, offset: 0 }
    });
    expect(searchRes.code).toBe(200);
    expect(searchRes.data.total).toBe(0);
    expect(searchRes.data.list).toHaveLength(0);
  });

  it('transparently hides legacy SYSTEM_ROOT sentinel under collection-level permissions', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'legacy-root-acl-dataset',
        type: DatasetTypeEnum.apiDataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com', authorization: 'token' }
        },
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId)
      }
    });
    await insertResourcePermissionDoc({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: dataset._id,
      permission: ReadPermissionVal
    });

    const sentinel = await createCollectionDoc({
      name: 'ROOT_FOLDER',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'SYSTEM_ROOT',
      inheritPermission: true,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id
    });
    const topFolder = await createCollectionDoc({
      name: 'acl-top-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'dir-top',
      apiFileParentId: 'SYSTEM_ROOT',
      parentId: sentinel._id,
      inheritPermission: false,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      datasetId: dataset._id
    });
    await insertResourcePermissionDoc({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      resourceType: PerResourceTypeEnum.collection,
      resourceId: topFolder._id,
      permission: ReadPermissionVal
    });

    const res = await Call(listHandler, {
      auth: member,
      body: { datasetId: String(dataset._id), pageSize: 10, offset: 0 }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list.map((item) => String(item._id))).toEqual([String(topFolder._id)]);
    expect(res.data.list[0]?.parentId ?? null).toBeNull();
  });
});
