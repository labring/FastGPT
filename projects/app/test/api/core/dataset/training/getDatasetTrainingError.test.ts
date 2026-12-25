import handler, {
  type getDatasetTrainingErrorBody,
  type getDatasetTrainingErrorResponse
} from '@/pages/api/core/dataset/training/getDatasetTrainingError';
import hasErrorHandler from '@/pages/api/core/dataset/training/hasDatasetTrainingError';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { DatasetTrainingErrorPaginationLimits } from '@fastgpt/global/openapi/core/dataset/training/api';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { insertDatasetDataDoc, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { getFakeUsers, getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it } from 'vitest';

type EmptyQuery = Record<string, never>;

describe('dataset training error list test', () => {
  it('applies collection read permissions to error presence, totals and both pages', async () => {
    const {
      owner,
      members: [reader]
    } = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Collection error permissions',
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        vectorModel: 'test',
        agentModel: 'test',
        collectionPermissionEnabled: true
      }
    });
    const datasetId = String(dataset._id);
    const scope = { teamId: owner.teamId, tmbId: owner.tmbId, datasetId };
    const [restricted, readable] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: ['Restricted', 'Readable'].map((name) => ({
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        datasetId,
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name),
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: false
      }))
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.dataset,
        teamId: owner.teamId,
        resourceId: dataset._id,
        tmbId: reader.tmbId,
        permission: ReadPermissionVal
      },
      {
        resourceType: PerResourceTypeEnum.collection,
        teamId: owner.teamId,
        resourceId: readable._id,
        tmbId: reader.tmbId,
        permission: ReadPermissionVal
      }
    ]);

    const createError = (collectionId: string, q: string) =>
      insertDatasetDataDoc({
        ...scope,
        collectionId,
        q,
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
        indexError: true,
        indexErrorMsg: 'Rebuild failed'
      });
    await createError(String(restricted._id), 'Restricted source');
    await datasetQaTrainingService.createMany({
      items: [
        {
          ...scope,
          collectionId: String(restricted._id),
          q: 'Restricted QA source',
          status: 'error',
          errorMsg: 'QA failed'
        }
      ]
    });
    const errors = await Call(handler, { auth: reader, body: { datasetId } });
    expect(errors).toMatchObject({ code: 200, data: { total: 0, list: [] } });
    expect(await Call(hasErrorHandler, { auth: reader, query: { datasetId } })).toMatchObject({
      code: 200,
      data: { hasError: false }
    });

    // 同一篇受限文档，跨团队管理员通过鉴权后，异常标识、按库和按篇列表均应能定位。
    const other = await getUser('training-error-admin');
    const admin = { ...other, isRoot: true };
    const denied = await Call(handler, { auth: other, body: { datasetId } });
    expect(denied.error).toBe(DatasetErrEnum.unAuthDataset);
    expect((await Call(hasErrorHandler, { auth: admin, query: { datasetId } })).data).toEqual({
      hasError: true
    });
    for (const body of [{ datasetId }, { datasetId, collectionId: restricted._id }]) {
      expect((await Call(handler, { auth: admin, body })).data).toMatchObject({
        total: 1,
        list: [{ collection: { collectionId: restricted._id }, errorCount: 2 }]
      });
    }

    await createError(String(readable._id), 'Readable source');
    const page = (collectionId?: string) =>
      Call(handler, { auth: reader, body: { datasetId, collectionId, offset: 0, pageSize: 1 } });

    const expected = {
      code: 200,
      data: {
        total: 1,
        list: [
          { collection: { collectionId: String(readable._id) }, items: [{ q: 'Readable source' }] }
        ]
      }
    };
    expect(await page()).toMatchObject(expected);
    expect(await page(String(readable._id))).toMatchObject(expected);
    expect((await page(String(restricted._id))).code).not.toBe(200);
  });

  it('returns draft indexes for initial failures and saved indexes for rebuild failures', async () => {
    const { root, scope } = await createDatasetCollectionFixture();
    const draftIndexes = [
      { type: DatasetDataIndexTypeEnum.custom, text: 'Custom index draft' },
      { type: DatasetDataIndexTypeEnum.question, text: 'Generated question draft' }
    ];
    const builtIndex = { type: DatasetDataIndexTypeEnum.custom, text: 'Indexed text' };
    const [initialError, rebuildError] = await insertDatasetDataDocs([
      {
        ...scope,
        q: 'First index',
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'Embedding failed',
        draftIndexes
      },
      {
        ...scope,
        q: 'Rebuild',
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
        indexError: true,
        indexErrorMsg: 'Rebuild failed',
        indexes: [{ ...builtIndex, dataId: 'saved-vector' }]
      }
    ]);
    const res = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, { auth: root, body: { datasetId: scope.datasetId } });

    expect(res.code).toBe(200);
    const items = res.data.list[0].items;
    expect(items.find(({ _id }) => _id === String(initialError._id))?.indexes).toEqual(
      draftIndexes
    );
    expect(items.find(({ _id }) => _id === String(rebuildError._id))?.indexes).toEqual([
      builtIndex
    ]);
  });

  it('should paginate error collections and load more chunks inside one collection', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const [fileCollection, linkCollection] = await injectRepo(
      DatasetCollectionRepoToken
    ).createMany({
      items: [
        {
          name: 'file',
          nameSortKey: buildDatasetCollectionNameSortKey('file'),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          updateTime: new Date('2025-01-01'),
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1,
            parse: { status: 'error', errorMsg: 'file parse error' }
          }
        },
        {
          name: 'link',
          nameSortKey: buildDatasetCollectionNameSortKey('link'),
          type: DatasetCollectionTypeEnum.link,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          rawLink: 'https://example.com',
          updateTime: new Date('2025-01-02')
        }
      ]
    });

    const scope = { teamId: root.teamId, tmbId: root.tmbId, datasetId: dataset._id };
    await insertDatasetDataDoc({
      ...scope,
      collectionId: fileCollection._id,
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexRunning,
      indexError: true,
      indexErrorMsg: 'file error',
      chunkIndex: 2
    });
    await datasetQaTrainingService.createMany({
      items: [
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: String(scope.datasetId),
          collectionId: String(fileCollection._id),
          q: 'pending',
          status: 'active'
        },
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: String(scope.datasetId),
          collectionId: String(linkCollection._id),
          q: 'source',
          status: 'error',
          errorMsg: 'link error'
        }
      ]
    });

    const firstPageRes = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      body: {
        datasetId: dataset._id,
        pageSize: 1,
        offset: 0,
        itemPagination: { offset: 0, pageSize: 1 }
      }
    });

    expect(firstPageRes.code).toBe(200);
    expect(firstPageRes.data.total).toBe(2);
    expect(firstPageRes.data.list).toHaveLength(1);
    expect(firstPageRes.data.list[0].collection.name).toBe('file');
    expect(firstPageRes.data.list[0].errorCount).toBe(2);
    expect(firstPageRes.data.list[0].hasMoreItems).toBe(true);
    expect(firstPageRes.data.list[0].items).toHaveLength(1);
    expect(firstPageRes.data.list[0].items[0].mode).toBe(TrainingModeEnum.parse);
    expect(firstPageRes.data.list[0].items[0]._id).toBe(String(fileCollection._id));

    const secondPageRes = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      body: {
        datasetId: dataset._id,
        pageSize: 1,
        offset: 1,
        itemPagination: { offset: 0, pageSize: 1 }
      }
    });

    expect(secondPageRes.code).toBe(200);
    expect(secondPageRes.data.total).toBe(2);
    expect(secondPageRes.data.list).toHaveLength(1);
    expect(secondPageRes.data.list[0].collection.name).toBe('link');
    expect(secondPageRes.data.list[0].errorCount).toBe(1);
    expect(secondPageRes.data.list[0].hasMoreItems).toBe(false);
    expect(secondPageRes.data.list[0].items[0].mode).toBe(TrainingModeEnum.qa);

    const loadMoreRes = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      body: {
        datasetId: dataset._id,
        collectionId: fileCollection._id,
        pageSize: 1,
        offset: 0,
        itemPagination: { offset: 1, pageSize: 1 }
      }
    });

    expect(loadMoreRes.code).toBe(200);
    expect(loadMoreRes.data.total).toBe(1);
    expect(loadMoreRes.data.list).toHaveLength(1);
    expect(loadMoreRes.data.list[0].collection.name).toBe('file');
    expect(loadMoreRes.data.list[0].errorCount).toBe(2);
    expect(loadMoreRes.data.list[0].hasMoreItems).toBe(false);
    expect(loadMoreRes.data.list[0].items).toHaveLength(1);
    expect(loadMoreRes.data.list[0].items[0].mode).toBe(TrainingModeEnum.rebuildIndex);
  });

  it('uses the common default and returns more than 20 collections when requested', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModel: 'test',
        agentModel: 'test'
      }
    });
    const collections = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: Array.from({ length: 21 }, (_, index) => {
        const name = `error-${index}`;
        return {
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          type: DatasetCollectionTypeEnum.file,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id)
        };
      })
    });
    await datasetQaTrainingService.createMany({
      items: collections.map((collection) => ({
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(dataset._id),
        collectionId: String(collection._id),
        q: 'source',
        status: 'error' as const,
        errorMsg: 'training failed',
        chunkIndex: 0
      }))
    });

    const defaultPage = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, { auth: root, body: { datasetId: dataset._id } });
    expect(defaultPage.code).toBe(200);
    expect(defaultPage.data.total).toBe(21);
    expect(defaultPage.data.list).toHaveLength(20);

    const largerPage = await Call<
      getDatasetTrainingErrorBody,
      EmptyQuery,
      getDatasetTrainingErrorResponse
    >(handler, {
      auth: root,
      body: { datasetId: dataset._id, pageSize: PaginationPageSizeLimit + 1, offset: 0 }
    });
    expect(largerPage.code).toBe(200);
    expect(largerPage.data.total).toBe(21);
    expect(largerPage.data.list).toHaveLength(21);
  });

  it.each([
    {
      name: 'invalid itemPagination.offset',
      body: {
        datasetId: '507f1f77bcf86cd799439011',
        pageSize: 1,
        offset: 0,
        itemPagination: { offset: 'not-a-number', pageSize: 1 }
      }
    },
    {
      name: 'oversized itemPagination.pageSize',
      body: {
        datasetId: '507f1f77bcf86cd799439011',
        pageSize: 1,
        offset: 0,
        itemPagination: {
          offset: 0,
          pageSize: DatasetTrainingErrorPaginationLimits.maxItemPageSize + 1
        }
      }
    },
    {
      name: 'invalid pageSize',
      body: {
        datasetId: '507f1f77bcf86cd799439011',
        pageSize: 'not-a-number',
        offset: 0,
        itemPagination: { offset: 0, pageSize: 1 }
      }
    }
  ])('should reject $name before querying Mongo', async ({ body }) => {
    const res = await Call<any, EmptyQuery, getDatasetTrainingErrorResponse>(handler, {
      body
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBeInstanceOf(ApiRequestInputParseError);
  });
});
