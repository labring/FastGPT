import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/dataset/list';
import handlerV2 from '@/pages/api/core/dataset/listV2';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { CreateDatasetWriteInput } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as collectionEntity from '@fastgpt/service/core/dataset/collection/entity';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AppListSortEnum, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getAppVersionCollection } from '@test/utils/appVersionFixture';
import type {
  GetDatasetListBody,
  GetDatasetListResponse,
  GetDatasetListV2Body,
  GetDatasetListV2Response
} from '@fastgpt/global/openapi/core/dataset/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import {
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { getFakeUsers, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';

const createDataset = (data: CreateDatasetWriteInput) =>
  injectRepo(DatasetRepoToken).create({ data });

const createDatasets = (items: readonly CreateDatasetWriteInput[]) =>
  Promise.all(items.map((data) => createDataset(data)));

describe('POST /api/core/dataset/list', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('组合类型和创建者筛选，并支持创建顺序与空选择', async () => {
    const owner = await getUser(`dataset-filter-owner-${getNanoid(6)}`);
    const member = await getUser(`dataset-filter-member-${getNanoid(6)}`, owner.teamId);

    const olderId = Types.ObjectId.createFromTime(1_700_000_000);
    const newerId = Types.ObjectId.createFromTime(1_800_000_000);
    const [olderDataset, newerDataset] = await createDatasets([
      {
        _id: olderId.toHexString(),
        teamId: String(owner.teamId),
        tmbId: String(member.tmbId),
        name: 'Older website dataset',
        type: DatasetTypeEnum.websiteDataset,
        createTime: olderId.getTimestamp()
      },
      {
        _id: newerId.toHexString(),
        teamId: String(owner.teamId),
        tmbId: String(member.tmbId),
        name: 'Newer website dataset',
        type: DatasetTypeEnum.websiteDataset,
        createTime: newerId.getTimestamp()
      },
      {
        teamId: String(owner.teamId),
        tmbId: String(member.tmbId),
        name: 'Other type dataset',
        type: DatasetTypeEnum.dataset
      },
      {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'Owner website dataset',
        type: DatasetTypeEnum.websiteDataset
      }
    ]);

    const filtered = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      {
        auth: owner,
        body: {
          parentId: null,
          type: [DatasetTypeEnum.folder, DatasetTypeEnum.websiteDataset],
          tmbIds: [String(member.tmbId)],
          sort: AppListSortEnum.createTimeAsc
        }
      }
    );
    expect(filtered.code).toBe(200);
    expect(filtered.data.map((item) => String(item._id))).toEqual([
      String(olderDataset._id),
      String(newerDataset._id)
    ]);
    expect(filtered.data.map((item) => item.createTime)).toEqual([
      olderId.getTimestamp(),
      newerId.getTimestamp()
    ]);

    const empty = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      {
        auth: owner,
        body: { parentId: null, tmbIds: [] }
      }
    );
    expect(empty.data).toEqual([]);

    const filteredV2 = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: owner,
      body: {
        parentId: null,
        type: [DatasetTypeEnum.folder, DatasetTypeEnum.websiteDataset],
        tmbIds: [String(member.tmbId)],
        sort: AppListSortEnum.createTimeAsc
      }
    });
    expect(filteredV2.code).toBe(200);
    expect(filteredV2.data.total).toBe(2);
    expect(filteredV2.data.list.map((item) => String(item._id))).toEqual([
      String(olderDataset._id),
      String(newerDataset._id)
    ]);

    const emptyV2 = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: owner,
      body: { parentId: null, tmbIds: [] }
    });
    expect(emptyV2.data).toEqual({ list: [], total: 0 });
  });

  it('keeps the original array response', async () => {
    const user = await getUser(`dataset-list-${getNanoid(6)}`);
    const updateTimes = [
      new Date('2024-01-03T00:00:00.000Z'),
      new Date('2024-01-02T00:00:00.000Z'),
      new Date('2024-01-01T00:00:00.000Z')
    ];

    await createDatasets(
      updateTimes.map((updateTime, index) => ({
        name: `Dataset ${index + 1}`,
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        updateTime
      }))
    );
    const res = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      {
        auth: user,
        body: { type: DatasetTypeEnum.dataset }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data).toHaveLength(3);
    expect(res.data[0].name).toBe('Dataset 1');
  });

  it('returns a stable paginated result from V2', async () => {
    const user = await getUser(`dataset-list-v2-${getNanoid(6)}`);
    const datasets = await createDatasets(
      [3, 2, 1].map((index) => ({
        name: `Dataset ${index}`,
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        updateTime: new Date(`2024-01-0${index}T00:00:00.000Z`)
      }))
    );
    await injectRepo(DatasetCollectionRepoToken).createMany({
      items: datasets.flatMap((dataset, index) =>
        Array.from({ length: index + 1 }, (_, fileIndex) => {
          const name = `${dataset.name} file ${fileIndex}`;
          return {
            name,
            nameSortKey: buildDatasetCollectionNameSortKey(name),
            type: DatasetCollectionTypeEnum.file,
            teamId: String(user.teamId),
            tmbId: String(user.tmbId),
            datasetId: dataset._id
          };
        })
      )
    });
    const countSpy = vi.spyOn(collectionEntity, 'countDatasetCollectionsByDatasetIds');
    const res = await Call<GetDatasetListV2Body, Record<string, never>, GetDatasetListV2Response>(
      handlerV2,
      {
        auth: user,
        body: { type: DatasetTypeEnum.dataset, pageNum: 2, pageSize: 1, withFileCount: true }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(3);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].name).toBe('Dataset 2');
    expect(res.data.list[0].fileCount).toBe(2);
    expect(res.data.list[0]).not.toHaveProperty('appCount');
    expect(countSpy).toHaveBeenCalledExactlyOnceWith({
      teamId: String(user.teamId),
      datasetIds: [String(res.data.list[0]._id)]
    });
  });
  it('returns owner app counts when requested', async () => {
    const user = await getUser(`dataset-list-app-count-${getNanoid(6)}`);
    const dataset = await createDataset({
      name: 'Dataset without references',
      type: DatasetTypeEnum.dataset,
      teamId: String(user.teamId),
      tmbId: String(user.tmbId)
    });

    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: user,
      body: { type: DatasetTypeEnum.dataset, withAppCount: true }
    });
    expect(response.code).toBe(200);
    const countedDataset = response.data.list.find(
      (item) => String(item._id) === String(dataset._id)
    );
    expect(countedDataset).toMatchObject({ appCount: 0 });
  });
  it('omits folder counts and counts direct references for child datasets', async () => {
    const user = await getUser(`dataset-list-folder-count-${getNanoid(6)}`);
    const folderId = new Types.ObjectId();
    const datasetId = new Types.ObjectId();
    const appId = new Types.ObjectId();
    const publishedVersionId = new Types.ObjectId();

    await createDatasets([
      {
        _id: folderId.toHexString(),
        name: 'Dataset folder',
        type: DatasetTypeEnum.folder,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: null
      },
      {
        _id: datasetId.toHexString(),
        name: 'Referenced dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: folderId.toHexString()
      }
    ]);
    await MongoApp.create({
      _id: appId,
      name: 'App referencing dataset',
      type: AppTypeEnum.workflow,
      teamId: user.teamId,
      tmbId: user.tmbId,
      parentId: null,
      publishedVersionId,
      deleteTime: null
    });
    await getAppVersionCollection().insertOne({
      _id: publishedVersionId,
      appId,
      tmbId: new Types.ObjectId(user.tmbId),
      time: new Date(),
      isPublish: true,
      resources: [{ type: 'dataset', id: String(datasetId) }]
    });

    const folderResponse = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: user,
      body: { parentId: null, withAppCount: true }
    });
    const folder = folderResponse.data.list.find((item) => String(item._id) === String(folderId));
    expect(folder).toBeDefined();
    expect(folder).not.toHaveProperty('appCount');

    const childResponse = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: user,
      body: { parentId: String(folderId), withAppCount: true }
    });
    expect(
      childResponse.data.list.find((item) => String(item._id) === String(datasetId))
    ).toMatchObject({ appCount: 1 });
  });
  it.each([undefined, false])(
    'skips file counting when withFileCount is %s',
    async (withFileCount) => {
      const user = await getUser(`dataset-list-without-file-count-${getNanoid(6)}`);
      await createDataset({
        name: 'Dataset without requested file count',
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId)
      });
      const countSpy = vi.spyOn(collectionEntity, 'countDatasetCollectionsByDatasetIds');

      const response = await Call<
        GetDatasetListV2Body,
        Record<string, never>,
        GetDatasetListV2Response
      >(handlerV2, {
        auth: user,
        body: { parentId: null, withFileCount, withAppCount: true }
      });

      expect(response.code).toBe(200);
      expect(response.data.list).toHaveLength(1);
      expect(response.data.list[0]).not.toHaveProperty('fileCount');
      expect(response.data.list[0].appCount).toBe(0);
      expect(countSpy).not.toHaveBeenCalled();
    }
  );

  it('returns non-folder file counts when requested and omits them for folders', async () => {
    const user = await getUser(`dataset-list-file-count-${getNanoid(6)}`);
    const parentFolderId = new Types.ObjectId();
    const datasetId = new Types.ObjectId();
    const rootDatasetId = new Types.ObjectId();
    const emptyDatasetId = new Types.ObjectId();
    const collectionFolderId = new Types.ObjectId();

    await createDatasets([
      {
        _id: parentFolderId.toHexString(),
        name: 'Dataset folder',
        type: DatasetTypeEnum.folder,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: null
      },
      {
        _id: datasetId.toHexString(),
        name: 'Dataset inside folder',
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: parentFolderId.toHexString()
      },
      {
        _id: rootDatasetId.toHexString(),
        name: 'Root dataset with one file',
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: null
      },
      {
        _id: emptyDatasetId.toHexString(),
        name: 'Empty dataset',
        type: DatasetTypeEnum.dataset,
        teamId: String(user.teamId),
        tmbId: String(user.tmbId),
        parentId: null
      }
    ]);
    await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          _id: collectionFolderId.toHexString(),
          name: 'Inner folder',
          nameSortKey: buildDatasetCollectionNameSortKey('Inner folder'),
          type: DatasetCollectionTypeEnum.folder,
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId: datasetId.toHexString()
        },
        {
          name: 'File in root',
          nameSortKey: buildDatasetCollectionNameSortKey('File in root'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId: datasetId.toHexString()
        },
        {
          name: 'Nested file',
          nameSortKey: buildDatasetCollectionNameSortKey('Nested file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId: datasetId.toHexString(),
          parentId: collectionFolderId.toHexString()
        },
        {
          name: 'Root dataset file',
          nameSortKey: buildDatasetCollectionNameSortKey('Root dataset file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(user.teamId),
          tmbId: String(user.tmbId),
          datasetId: rootDatasetId.toHexString()
        }
      ]
    });

    const rootResponse = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: user,
      body: { parentId: null, withFileCount: true }
    });
    const findRow = (response: typeof rootResponse, id: Types.ObjectId) =>
      response.data.list.find((item) => String(item._id) === String(id));

    // folder 行不返回文件数
    expect(findRow(rootResponse, parentFolderId)).not.toHaveProperty('fileCount');
    expect(findRow(rootResponse, rootDatasetId)).toMatchObject({ fileCount: 1 });
    expect(findRow(rootResponse, emptyDatasetId)).toMatchObject({ fileCount: 0 });

    const childResponse = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: user,
      body: { parentId: String(parentFolderId), withFileCount: true }
    });
    // folder 内的文件也计入，folder 自身不计入
    expect(findRow(childResponse, datasetId)).toMatchObject({ fileCount: 2 });
  });

  it('omits dataset app counts for non-owners when requested', async () => {
    const { owner, members } = await getFakeUsers(1);
    const dataset = await createDataset({
      name: 'Shared dataset',
      type: DatasetTypeEnum.dataset,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId)
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: owner.teamId,
      resourceId: String(dataset._id),
      tmbId: members[0].tmbId,
      permission: ReadPermissionVal
    });

    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: members[0],
      body: { type: DatasetTypeEnum.dataset }
    });
    const visibleDataset = response.data.list.find(
      (item) => String(item._id) === String(dataset._id)
    );

    expect(response.code).toBe(200);
    expect(visibleDataset).toBeDefined();
    expect(visibleDataset?.appCount).toBeUndefined();
  });

  it('lists navigable Dataset folders separately from readable empty folders', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [rootFolder, nestedFolder, readableDataset, readableEmptyFolder, hiddenEmptyFolder] =
      await createDatasets([
        {
          name: 'Root',
          type: DatasetTypeEnum.folder,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        {
          name: 'Nested',
          type: DatasetTypeEnum.folder,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        {
          name: 'Readable child',
          type: DatasetTypeEnum.dataset,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        {
          name: 'Readable empty',
          type: DatasetTypeEnum.folder,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        {
          name: 'Hidden empty',
          type: DatasetTypeEnum.folder,
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        }
      ]);
    await injectRepo(DatasetRepoToken).moveById({
      id: nestedFolder._id,
      parentId: rootFolder._id
    });
    await injectRepo(DatasetRepoToken).moveById({
      id: readableDataset._id,
      parentId: nestedFolder._id
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: owner.teamId,
        resourceId: readableDataset._id,
        tmbId: members[0].tmbId,
        permission: ReadPermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: owner.teamId,
        resourceId: readableEmptyFolder._id,
        tmbId: members[0].tmbId,
        permission: ReadPermissionVal
      }
    ]);

    const firstPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: members[0], body: { pageSize: 1 } });
    const secondPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: members[0], body: { pageNum: 2, pageSize: 1 } });
    const rootItems = [...firstPage.data.list, ...secondPage.data.list];
    expect(firstPage.data.total).toBe(2);
    expect(secondPage.data.total).toBe(2);
    expect(rootItems.map(({ _id }) => String(_id))).toContain(String(rootFolder._id));
    expect(rootItems.map(({ _id }) => String(_id))).toContain(String(readableEmptyFolder._id));
    expect(rootItems.map(({ _id }) => String(_id))).not.toContain(String(hiddenEmptyFolder._id));
    expect(
      rootItems.find(({ _id }) => String(_id) === String(rootFolder._id))?.folderAccessMode
    ).toBe('navigate');
    expect(
      rootItems.find(({ _id }) => String(_id) === String(readableEmptyFolder._id))?.folderAccessMode
    ).toBe('read');

    const emptyRootPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: members[0], body: { parentId: '' } });
    expect(emptyRootPage.data.total).toBe(2);
    expect(emptyRootPage.data.list.map(({ _id }) => String(_id))).toContain(String(rootFolder._id));

    const childPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: members[0], body: { parentId: String(rootFolder._id) } });
    expect(childPage.data.list).toMatchObject([
      { _id: String(nestedFolder._id), folderAccessMode: 'navigate' }
    ]);

    const searchPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: members[0],
      body: { parentId: String(rootFolder._id), searchKey: 'Readable child' }
    });
    expect(searchPage.data.total).toBe(1);
    expect(searchPage.data.list.map(({ _id }) => String(_id))).toEqual([
      String(readableDataset._id)
    ]);
    expect(searchPage.data.list[0]).not.toHaveProperty('folderAccessMode');

    const rootSearchPage = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, {
      auth: members[0],
      body: { searchKey: 'Readable child' }
    });
    expect(rootSearchPage.data.total).toBe(1);
    expect(rootSearchPage.data.list.map(({ _id }) => String(_id))).toEqual([
      String(readableDataset._id)
    ]);
  });

  it('normalizes nullish avatar and intro from legacy records in V2', async () => {
    const user = await getUser(`dataset-list-v2-legacy-${getNanoid(6)}`);
    const dataset = await createDataset({
      name: 'Legacy Dataset',
      type: DatasetTypeEnum.dataset,
      teamId: String(user.teamId),
      tmbId: String(user.tmbId),
      updateTime: new Date('2024-01-01T00:00:00.000Z')
    });
    await connectionMongo.connection
      .collection('datasets')
      .updateOne(
        { _id: new Types.ObjectId(dataset._id) },
        { $set: { avatar: null }, $unset: { intro: '' } }
      );

    const res = await Call<GetDatasetListV2Body, Record<string, never>, GetDatasetListV2Response>(
      handlerV2,
      {
        auth: user,
        body: { type: DatasetTypeEnum.dataset }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.list).toContainEqual(
      expect.objectContaining({ name: 'Legacy Dataset', avatar: '/icon/logo.svg', intro: '' })
    );
  });
});

describe('POST /api/core/dataset/list - team owner under DISABLE_APIDATASET_SUPER_ADMIN', () => {
  afterEach(() => {
    setDisableApiDatasetSuperAdmin(false);
  });

  it('只按 ACL 暴露 API 文件库，普通知识库仍走团队 owner 旁路', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const [apiDataset, ordinaryDataset] = await createDatasets([
      {
        name: 'api-dataset',
        teamId: String(owner.teamId),
        tmbId: String(member.tmbId),
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      },
      { name: 'ordinary-dataset', teamId: String(owner.teamId), tmbId: String(member.tmbId) }
    ]);

    const response = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      { auth: owner, body: { parentId: null } }
    );

    expect(response.code).toBe(200);
    expect(response.data.map((item) => String(item._id))).toEqual([String(ordinaryDataset._id)]);
    expect(response.data[0].permission.isOwner).toBe(true);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: owner.teamId,
      resourceId: apiDataset._id,
      tmbId: owner.tmbId,
      permission: ReadPermissionVal
    });
    const granted = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      { auth: owner, body: { parentId: null } }
    );
    expect(granted.code).toBe(200);
    expect(
      granted.data.find((item) => String(item._id) === String(apiDataset._id))?.permission
    ).toMatchObject({ hasReadPer: true, isOwner: false });
  });

  it('API 文件库的 dataset 所有者即使没有 ACL 行也保留 owner 身份', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const [ownedByTeamOwner] = await createDatasets([
      {
        name: 'owned-by-team-owner',
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      },
      {
        name: 'owned-by-member',
        teamId: String(owner.teamId),
        tmbId: String(member.tmbId),
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      }
    ]);

    const response = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      { auth: owner, body: { parentId: null } }
    );

    expect(response.code).toBe(200);
    expect(response.data.map((item) => String(item._id))).toEqual([String(ownedByTeamOwner._id)]);
    expect(response.data[0].permission.isOwner).toBe(true);
  });

  it('省略 parentId 时 list 与 listV2 对团队 owner 均不限目录，显式 null 或空串仅查根目录', async () => {
    const owner = await getUser(`dataset-nested-parent-${getNanoid(6)}`);
    const rootFolder = await createDataset({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      parentId: null,
      type: DatasetTypeEnum.folder,
      ancestorIds: [],
      name: 'Root Folder',
      updateTime: new Date('2026-01-01T00:00:00.000Z')
    });
    const subFolder = await createDataset({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      parentId: rootFolder._id,
      type: DatasetTypeEnum.folder,
      ancestorIds: [rootFolder._id],
      name: 'Sub Folder',
      updateTime: new Date('2026-01-02T00:00:00.000Z')
    });
    const leafDataset = await createDataset({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      parentId: subFolder._id,
      type: DatasetTypeEnum.dataset,
      name: 'Leaf Dataset',
      updateTime: new Date('2026-01-03T00:00:00.000Z')
    });
    const allIds = [rootFolder._id, subFolder._id, leafDataset._id].sort();

    // 1. 省略 parentId（undefined）：与基线 parseParentIdInMongo(undefined) === {} 一致，不限目录返回全部 3 条。
    const listAll = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      { auth: owner, body: {} }
    );
    expect(listAll.code).toBe(200);
    expect(listAll.data.map((item) => String(item._id)).sort()).toEqual(allIds);

    const listV2All = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: owner, body: {} });
    expect(listV2All.code).toBe(200);
    expect(listV2All.data.total).toBe(3);
    expect(listV2All.data.list.map((item) => String(item._id)).sort()).toEqual(allIds);

    // V2 分页场景下 total 同样覆盖全部嵌套目录，不退化为根目录条数。
    const listV2Paged = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: owner, body: { pageNum: 1, pageSize: 2 } });
    expect(listV2Paged.code).toBe(200);
    expect(listV2Paged.data.total).toBe(3);
    expect(listV2Paged.data.list).toHaveLength(2);

    // 2. 显式传入 parentId: null 或 ''：仅查根目录（1 条）。
    for (const rootParentId of [null, ''] as const) {
      const listRoot = await Call<
        GetDatasetListBody,
        Record<string, never>,
        GetDatasetListResponse
      >(handler, { auth: owner, body: { parentId: rootParentId } });
      expect(listRoot.code).toBe(200);
      expect(listRoot.data.map((item) => String(item._id))).toEqual([rootFolder._id]);

      const listV2Root = await Call<
        GetDatasetListV2Body,
        Record<string, never>,
        GetDatasetListV2Response
      >(handlerV2, { auth: owner, body: { parentId: rootParentId } });
      expect(listV2Root.code).toBe(200);
      expect(listV2Root.data.total).toBe(1);
      expect(listV2Root.data.list.map((item) => String(item._id))).toEqual([rootFolder._id]);
    }

    // 3. 显式指定父目录 ID：仅查直接子项。
    const listSub = await Call<GetDatasetListBody, Record<string, never>, GetDatasetListResponse>(
      handler,
      { auth: owner, body: { parentId: rootFolder._id } }
    );
    expect(listSub.code).toBe(200);
    expect(listSub.data.map((item) => String(item._id))).toEqual([subFolder._id]);

    const listV2Sub = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handlerV2, { auth: owner, body: { parentId: rootFolder._id } });
    expect(listV2Sub.code).toBe(200);
    expect(listV2Sub.data.total).toBe(1);
    expect(listV2Sub.data.list.map((item) => String(item._id))).toEqual([subFolder._id]);
  });
});
