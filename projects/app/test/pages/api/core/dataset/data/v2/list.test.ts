import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  GetDatasetDataListResponseSchema,
  type GetDatasetDataListBody,
  type GetDatasetDataListResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { Call } from '@test/utils/request';

const {
  mockAuthDatasetCollection,
  mockListPage,
  mockReplaceS3KeysToPreviewUrls,
  mockCreateS3DownloadAccessUrl,
  mockGetFileMetadata,
  mockMongoDatasetImageFind,
  mockMongoDatasetImageLean,
  mockHasLegacyMongoSource,
  datasetDataRepoOverrides
} = vi.hoisted(() => ({
  mockAuthDatasetCollection: vi.fn(),
  mockListPage: vi.fn(),
  mockReplaceS3KeysToPreviewUrls: vi.fn(),
  mockCreateS3DownloadAccessUrl: vi.fn(),
  mockGetFileMetadata: vi.fn(),
  mockMongoDatasetImageLean: vi.fn<() => Promise<Array<{ _id: string; length: number }>>>(),
  mockMongoDatasetImageFind:
    vi.fn<() => { lean: () => Promise<Array<{ _id: string; length: number }>> }>(),
  mockHasLegacyMongoSource: vi.fn<() => boolean>(),
  datasetDataRepoOverrides: {} as Partial<DatasetDataRepository>
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mockAuthDatasetCollection
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/db/dialect', () => ({
  hasLegacyMongoSource: mockHasLegacyMongoSource
}));

vi.mock('@fastgpt/service/core/dataset/image/schema', () => ({
  MongoDatasetImageSchema: {
    find: mockMongoDatasetImageFind
  }
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: mockGetFileMetadata
  })
}));

vi.mock('@fastgpt/service/common/s3/accessLink', () => ({
  createS3DownloadAccessUrl: mockCreateS3DownloadAccessUrl
}));

vi.mock('@fastgpt/service/common/s3/utils/preview', () => ({
  replaceS3KeysToPreviewUrls: mockReplaceS3KeysToPreviewUrls
}));

import handler from '@/pages/api/core/dataset/data/v2/list';

const datasetId = '68ad85a7463006c963799a05';
const collectionId = '68ad85a7463006c963799a06';

describe('GET /api/core/dataset/data/v2/list S3 key preview authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthDatasetCollection.mockResolvedValue({
      teamId: 'team-id',
      collection: {
        _id: collectionId,
        datasetId
      }
    });
    mockListPage.mockReset().mockResolvedValue({ total: 1, list: [] });
    datasetDataRepoOverrides.listPage = mockListPage;
    mockReplaceS3KeysToPreviewUrls.mockImplementation(
      ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
    );
    mockCreateS3DownloadAccessUrl.mockResolvedValue('https://example.com/signed-url');
    mockGetFileMetadata.mockResolvedValue({ contentLength: 1024 });
    mockHasLegacyMongoSource.mockReturnValue(true);
    mockMongoDatasetImageLean.mockResolvedValue([]);
    mockMongoDatasetImageFind.mockReturnValue({
      lean: mockMongoDatasetImageLean
    });
  });

  afterEach(() => {
    resetDalRepoOverrides(datasetDataRepoOverrides);
  });

  it('filters out foreign dataset keys from markdown preview and imageId access link creation', async () => {
    mockListPage.mockResolvedValue({
      total: 1,
      list: [
        {
          _id: '68ad85a7463006c963799a07',
          datasetId,
          collectionId,
          q: 'question',
          a: 'answer',
          chunkIndex: 0,
          imageId: 'dataset/foreign-dataset/image.png'
        }
      ]
    });

    const res = await Call<
      Pick<GetDatasetDataListBody, 'collectionId' | 'pageSize'>,
      Record<string, never>,
      GetDatasetDataListResponse
    >(handler, {
      body: {
        collectionId,
        pageSize: 10
      },
      query: {}
    });
    expect(res.code).toBe(200);
    const result = GetDatasetDataListResponseSchema.parse(res.data);

    // 1. replaceS3KeysToPreviewUrls 应接收针对本 datasetId 的 filter
    expect(mockReplaceS3KeysToPreviewUrls).toHaveBeenCalledWith({
      documentQuoteTexts: ['question', 'answer'],
      expiry: { ttlMs: 60 * 60 * 1000 },
      options: expect.objectContaining({
        filter: expect.any(Function)
      })
    });

    const filter = mockReplaceS3KeysToPreviewUrls.mock.calls[0]?.[0]?.options?.filter;
    expect(filter(`dataset/${datasetId}/valid.png`)).toBe(true);
    expect(filter('dataset/foreign-dataset/secret.png')).toBe(false);
    expect(filter('chat/app/user/chat/image.png')).toBe(false);

    // 2. 他库的 imageId 不得生成下载短链
    expect(mockCreateS3DownloadAccessUrl).not.toHaveBeenCalled();
    expect(result.list[0].imagePreviewUrl).toBeUndefined();
    // 也不得查询他库 S3 metadata
    expect(mockGetFileMetadata).not.toHaveBeenCalled();
  });

  it('signs own dataset imageId access link', async () => {
    const ownImageId = `dataset/${datasetId}/valid.png`;
    mockListPage.mockResolvedValue({
      total: 1,
      list: [
        {
          _id: '68ad85a7463006c963799a08',
          datasetId,
          collectionId,
          q: 'question',
          chunkIndex: 0,
          imageId: ownImageId
        }
      ]
    });

    const res = await Call<
      Pick<GetDatasetDataListBody, 'collectionId' | 'pageSize'>,
      Record<string, never>,
      GetDatasetDataListResponse
    >(handler, {
      body: {
        collectionId,
        pageSize: 10
      },
      query: {}
    });
    expect(res.code).toBe(200);
    const result = GetDatasetDataListResponseSchema.parse(res.data);

    expect(mockGetFileMetadata).toHaveBeenCalledWith(ownImageId);
    expect(mockCreateS3DownloadAccessUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        objectKey: ownImageId
      })
    );
    expect(result.list[0].imagePreviewUrl).toBe('https://example.com/signed-url');
  });

  it('queries legacy GridFS dataset_image metadata in Mongo dialect', async () => {
    const legacyImageId = '68ad85a7463006c963799a11';
    mockMongoDatasetImageLean.mockResolvedValue([{ _id: legacyImageId, length: 2048 }]);
    mockListPage.mockResolvedValue({
      total: 1,
      list: [
        {
          _id: '68ad85a7463006c963799a12',
          datasetId,
          collectionId,
          q: 'legacy image',
          a: '',
          chunkIndex: 0,
          imageId: legacyImageId
        }
      ]
    });

    const res = await Call<
      Pick<GetDatasetDataListBody, 'collectionId' | 'pageSize'>,
      Record<string, never>,
      GetDatasetDataListResponse
    >(handler, {
      body: {
        collectionId,
        pageSize: 10
      },
      query: {}
    });
    expect(res.code).toBe(200);
    const result = GetDatasetDataListResponseSchema.parse(res.data);

    expect(mockMongoDatasetImageFind).toHaveBeenCalledTimes(1);
    expect(result.list[0].imageSize).toBe(2048);
  });

  it('skips GridFS dataset_image queries and degrades to empty image sizes when no legacy Mongo source exists', async () => {
    mockHasLegacyMongoSource.mockReturnValue(false);
    const legacyImageId = '68ad85a7463006c963799a13';
    const ownS3ImageId = `dataset/${datasetId}/own-image.png`;
    mockListPage.mockResolvedValue({
      total: 2,
      list: [
        {
          _id: '68ad85a7463006c963799a14',
          datasetId,
          collectionId,
          q: 'legacy image',
          a: '',
          chunkIndex: 0,
          imageId: legacyImageId
        },
        {
          _id: '68ad85a7463006c963799a15',
          datasetId,
          collectionId,
          q: 's3 image',
          a: '',
          chunkIndex: 1,
          imageId: ownS3ImageId
        }
      ]
    });

    const res = await Call<
      Pick<GetDatasetDataListBody, 'collectionId' | 'pageSize'>,
      Record<string, never>,
      GetDatasetDataListResponse
    >(handler, {
      body: {
        collectionId,
        pageSize: 10
      },
      query: {}
    });
    expect(res.code).toBe(200);
    const result = GetDatasetDataListResponseSchema.parse(res.data);

    expect(mockMongoDatasetImageFind).not.toHaveBeenCalled();
    expect(result.list[0].imageSize).toBeUndefined();
    expect(result.list[1].imageSize).toBe(1024);
    expect(result.list[1].imagePreviewUrl).toBe('https://example.com/signed-url');
  });
});
