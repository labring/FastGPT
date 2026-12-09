import handler from '@/pages/api/core/dataset/listV2';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  GetDatasetListV2Body,
  GetDatasetListV2Response
} from '@fastgpt/global/openapi/core/dataset/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import {
  deleteOneResourcePermissionDoc,
  insertResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import * as resourceLookup from '@fastgpt/service/core/app/resourceLookup';
import { getFakeUsers, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDisableApiDatasetSuperAdmin } from '@test/utils/serviceEnv';

describe('POST /api/core/dataset/listV2 - datasetIds', () => {
  it.each(['pagination', 'ids'] as const)(
    'only queries reference counts when requested in %s mode',
    async (mode) => {
      const user = await getUser(`dataset-count-${getNanoid(6)}`);
      const dataset = await MongoDataset.create({
        name: 'Selectable dataset',
        teamId: user.teamId,
        tmbId: user.tmbId
      });
      const countSpy = vi.spyOn(resourceLookup, 'countTeamAppsByPublishedResourceGroups');
      try {
        const query = mode === 'ids' ? { datasetIds: [String(dataset._id)] } : { parentId: null };
        for (const withAppCount of [undefined, false]) {
          const result = await Call<
            GetDatasetListV2Body,
            Record<string, never>,
            GetDatasetListV2Response
          >(handler, {
            auth: user,
            body: { ...query, withAppCount }
          });
          expect(result.code).toBe(200);
          expect(result.data.list).toHaveLength(1);
          expect(result.data.list[0]).not.toHaveProperty('appCount');
        }
        expect(countSpy).not.toHaveBeenCalled();
        const counted = await Call<
          GetDatasetListV2Body,
          Record<string, never>,
          GetDatasetListV2Response
        >(handler, {
          auth: user,
          body: { ...query, withAppCount: true }
        });
        expect(counted.code).toBe(200);
        expect(counted.data.list[0]?.appCount).toBe(0);
        expect(countSpy).toHaveBeenCalledOnce();
      } finally {
        countSpy.mockRestore();
      }
    }
  );

  it('跨目录返回全部指定资源，并排除已删除资源', async () => {
    const user = await getUser(`dataset-ids-${getNanoid(6)}`);
    const parentId = new Types.ObjectId();
    const datasets = await MongoDataset.create(
      Array.from({ length: 51 }, (_, index) => ({
        name: `Selected ${index}`,
        type: index === 0 ? DatasetTypeEnum.folder : DatasetTypeEnum.dataset,
        teamId: user.teamId,
        tmbId: user.tmbId,
        parentId: index % 2 ? parentId : null
      }))
    );
    await MongoDatasetCollection.create({
      name: 'Selected file',
      type: DatasetCollectionTypeEnum.file,
      teamId: user.teamId,
      tmbId: user.tmbId,
      datasetId: datasets[1]._id
    });
    const [deleted] = await MongoDataset.create([
      {
        name: 'Deleted',
        teamId: user.teamId,
        tmbId: user.tmbId,
        deleteTime: new Date()
      },
      { name: 'Not requested', teamId: user.teamId, tmbId: user.tmbId }
    ]);
    const ids = datasets.map((dataset) => String(dataset._id));
    const response = await Call<unknown, Record<string, never>, GetDatasetListV2Response>(handler, {
      auth: user,
      body: {
        datasetIds: [...ids, ids[0], String(deleted._id), String(new Types.ObjectId())],
        parentId: String(new Types.ObjectId()),
        pageNum: 3,
        pageSize: 1,
        offset: 1000,
        withAppCount: true,
        withFileCount: true
      }
    });

    expect(response.code).toBe(200);
    expect(response.data.total).toBe(51);
    expect(response.data.list.map((dataset) => String(dataset._id)).sort()).toEqual(
      [...ids].sort()
    );
    expect(response.data.list.every((dataset) => dataset.permission.hasReadPer)).toBe(true);
    expect(
      response.data.list.find((dataset) => dataset.type === DatasetTypeEnum.dataset)
    ).toMatchObject({
      appCount: 0,
      sourceMember: { name: expect.any(String) }
    });
    expect(
      response.data.list.find((dataset) => String(dataset._id) === String(datasets[1]._id))
    ).toMatchObject({ fileCount: 1 });
    expect(
      response.data.list.find((dataset) => dataset.type === DatasetTypeEnum.folder)
    ).not.toHaveProperty('fileCount');
  });

  it('指定 ID 与团队及读取权限取交集，权限撤销后返回空列表', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const outsider = await getUser(`dataset-ids-other-team-${getNanoid(6)}`);
    const [readable, notRequested, forbidden, foreign] = await MongoDataset.create(
      ['Readable', 'Not requested', 'Forbidden', 'Other team'].map((name, index) => ({
        name,
        teamId: index === 3 ? outsider.teamId : owner.teamId,
        tmbId: index === 3 ? outsider.tmbId : owner.tmbId
      }))
    );
    await insertResourcePermissionDocs(
      [readable, notRequested, foreign].map((dataset) => ({
        resourceType: PerResourceTypeEnum.dataset,
        teamId: dataset.teamId,
        resourceId: dataset._id,
        tmbId: member.tmbId,
        permission: ReadPermissionVal
      }))
    );
    const body = {
      datasetIds: [readable, forbidden, foreign].map((dataset) => String(dataset._id))
    };
    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, { auth: member, body });

    expect(response.code).toBe(200);
    expect(response.data.total).toBe(1);
    expect(response.data.list.map((dataset) => String(dataset._id))).toEqual([
      String(readable._id)
    ]);
    expect(response.data.list[0].permission).toMatchObject({ hasReadPer: true, isOwner: false });

    await deleteOneResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: readable._id,
      tmbId: member.tmbId
    });
    const revoked = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, { auth: member, body });
    expect(revoked.code).toBe(200);
    expect(revoked.data).toEqual({ list: [], total: 0 });
  });

  it('保留类型、搜索和创建者筛选', async () => {
    const { owner, members } = await getFakeUsers(1);
    const datasets = await MongoDataset.create(
      [
        { name: 'Match target' },
        { name: 'Match wrong type', type: DatasetTypeEnum.websiteDataset },
        { name: 'Match wrong creator', tmbId: members[0].tmbId },
        { name: 'Other name' }
      ].map((dataset) => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        type: DatasetTypeEnum.dataset,
        ...dataset
      }))
    );
    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, {
      auth: owner,
      body: {
        datasetIds: datasets.map((dataset) => String(dataset._id)),
        type: [DatasetTypeEnum.dataset],
        searchKey: 'Match',
        tmbIds: [owner.tmbId]
      }
    });
    expect(response.code).toBe(200);
    expect(response.data.total).toBe(1);
    expect(response.data.list.map((dataset) => dataset.name)).toEqual(['Match target']);
  });

  it('不传 datasetIds 时保留目录范围和普通分页', async () => {
    const user = await getUser(`dataset-ids-empty-${getNanoid(6)}`);
    const datasets = await MongoDataset.create(
      [0, 1, 2].map((index) => ({
        name: `Dataset ${index}`,
        teamId: user.teamId,
        tmbId: user.tmbId,
        parentId: index === 2 ? new Types.ObjectId() : null,
        updateTime: new Date(2026, 0, index + 1)
      }))
    );
    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, {
      auth: user,
      body: { parentId: null, pageNum: 2, pageSize: 1 }
    });
    expect(response.code).toBe(200);
    expect(response.data.total).toBe(2);
    expect(response.data.list.map((dataset) => String(dataset._id))).toEqual([
      String(datasets[0]._id)
    ]);
  });

  it('非法 datasetIds 在 API 边界被拒绝', async () => {
    const response = await Call(handler, { body: { datasetIds: ['invalid-id'] } });
    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
  });

  it('无效 datasetIds 不会回退为分页查询', async () => {
    const response = await Call(handler, {
      body: { datasetIds: [], parentId: null, pageSize: 20 }
    });
    expect(response.error).toBeInstanceOf(ApiRequestInputParseError);
  });

  it('深层文件夹入口在根视图可见（不受创建深度策略限制）', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    // 造一条超过 MAX_FOLDER_DEPTH(4) 的历史嵌套：f0 -> f1 -> f2 -> f3 -> f4（5 层）。
    const chainIds = Array.from({ length: 5 }, () => new Types.ObjectId());
    await MongoDataset.insertMany(
      chainIds.map((_id, index) => ({
        _id,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: `deep-folder-${index}`,
        type: DatasetTypeEnum.folder,
        parentId: chainIds[index - 1] ?? null,
        ancestorIds: chainIds.slice(0, index),
        inheritPermission: false
      }))
    );
    // 中间层不授可读权限，只在最深层放一个可读知识库。
    // 此时根视图必须能给出通往它的首层文件夹入口（navigate 模式）。
    const deepDataset = await MongoDataset.create({
      name: 'deep-readable-dataset',
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: DatasetTypeEnum.dataset,
      parentId: String(chainIds[chainIds.length - 1]),
      inheritPermission: false
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId,
      resourceId: String(deepDataset._id),
      tmbId: String(member.tmbId),
      permission: ReadPermissionVal
    });

    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, { auth: member, body: { parentId: null } });

    expect(response.code).toBe(200);
    // 修复前路径解析被 MAX_FOLDER_DEPTH(4) 截断，f4 被丢弃，
    // 导致根视图缺少进入该分支的入口。
    expect(response.data.list.map((item) => String(item._id))).toContain(String(chainIds[0]));
  });
});

describe('POST /api/core/dataset/listV2 - team owner under DISABLE_APIDATASET_SUPER_ADMIN', () => {
  afterEach(() => {
    setDisableApiDatasetSuperAdmin(false);
  });

  it('只按 ACL 暴露 API 文件库：无 ACL 时隐藏，授权后可见且不是 owner', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const [apiDataset, ordinaryDataset] = await MongoDataset.create([
      {
        name: 'api-dataset',
        teamId: owner.teamId,
        tmbId: member.tmbId,
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      },
      { name: 'ordinary-dataset', teamId: owner.teamId, tmbId: member.tmbId }
    ]);
    await MongoDatasetCollection.create({
      name: 'api-file',
      type: DatasetCollectionTypeEnum.file,
      teamId: owner.teamId,
      tmbId: member.tmbId,
      datasetId: apiDataset._id
    });
    const list = (body: GetDatasetListV2Body) =>
      Call<GetDatasetListV2Body, Record<string, never>, GetDatasetListV2Response>(handler, {
        auth: owner,
        body
      });

    // 根视图与 ID 查询都不能靠团队 owner 身份拿到 API 文件库。
    const hidden = await list({ parentId: null, withFileCount: true });
    expect(hidden.code).toBe(200);
    expect(hidden.data.list.map((item) => String(item._id))).toEqual([String(ordinaryDataset._id)]);
    expect(hidden.data.list[0].permission.isOwner).toBe(true);
    const hiddenByIds = await list({
      datasetIds: [String(apiDataset._id), String(ordinaryDataset._id)]
    });
    expect(hiddenByIds.code).toBe(200);
    expect(hiddenByIds.data.list.map((item) => String(item._id))).toEqual([
      String(ordinaryDataset._id)
    ]);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: owner.teamId,
      resourceId: apiDataset._id,
      tmbId: owner.tmbId,
      permission: ReadPermissionVal
    });

    const visible = await list({ parentId: null, withFileCount: true });
    expect(visible.code).toBe(200);
    expect(visible.data.list.map((item) => String(item._id)).sort()).toEqual(
      [String(apiDataset._id), String(ordinaryDataset._id)].sort()
    );
    expect(
      visible.data.list.find((item) => String(item._id) === String(apiDataset._id))
    ).toMatchObject({ fileCount: 1, permission: { hasReadPer: true, isOwner: false } });
  });

  it('API 文件库的 dataset 所有者即使没有 ACL 行也保留可见性和 owner 身份', async () => {
    setDisableApiDatasetSuperAdmin(true);
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const [ownedByTeamOwner, ownedByMember] = await MongoDataset.create([
      {
        name: 'owned-by-team-owner',
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      },
      {
        name: 'owned-by-member',
        teamId: owner.teamId,
        tmbId: member.tmbId,
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      }
    ]);

    const response = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(handler, { auth: owner, body: { parentId: null } });

    expect(response.code).toBe(200);
    expect(response.data.list.map((item) => String(item._id))).toEqual([
      String(ownedByTeamOwner._id)
    ]);
    expect(response.data.list[0].permission).toMatchObject({ hasReadPer: true, isOwner: true });
  });
});
