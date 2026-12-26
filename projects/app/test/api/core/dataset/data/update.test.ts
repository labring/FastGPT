import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockAuthDatasetData,
  mockUpdateDatasetDataByIndexes,
  mockUpdateDatasetDataSystemIndexes,
  mockCreateVectorUsageRecorder,
  mockAddAuditLog,
  mockReplaceS3KeysToPreviewUrls,
  mockGetAuthorizedModelIds,
  mockEmbeddingModel
} = vi.hoisted(() => ({
  mockAuthDatasetData: vi.fn(),
  mockUpdateDatasetDataByIndexes: vi.fn(),
  mockUpdateDatasetDataSystemIndexes: vi.fn(),
  mockCreateVectorUsageRecorder: vi.fn(),
  mockAddAuditLog: vi.fn(),
  mockReplaceS3KeysToPreviewUrls: vi.fn(),
  mockGetAuthorizedModelIds: vi.fn(),
  mockEmbeddingModel: {
    modelId: '68ad85a7463006c963799a06',
    model: 'vision-embedding',
    name: 'Vision embedding',
    provider: 'openai',
    scope: 'system' as const,
    isActive: true,
    type: 'embedding',
    config: { defaultToken: 512, maxToken: 8192, weight: 100, vision: true }
  }
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: any) => handler
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetData: mockAuthDatasetData
}));

vi.mock('@fastgpt/service/core/dataset/entity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/entity')>()),
  findDatasetIndexModelReferences: vi.fn(async ({ datasetIds }: { datasetIds: string[] }) =>
    datasetIds.map((_id) => ({ _id, vectorModel: 'vision-embedding' }))
  )
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mockGetAuthorizedModelIds
}));

vi.mock('@/service/core/dataset/data/data', () => ({
  updateDatasetDataByIndexes: mockUpdateDatasetDataByIndexes,
  updateDatasetDataSystemIndexes: mockUpdateDatasetDataSystemIndexes
}));

vi.mock('@/service/support/wallet/usage/push', () => ({
  createVectorUsageRecorder: mockCreateVectorUsageRecorder
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mockAddAuditLog,
  getI18nDatasetType: vi.fn((type: string) => type)
}));

vi.mock('@fastgpt/service/common/s3/utils/preview', () => ({
  replaceS3KeysToPreviewUrls: mockReplaceS3KeysToPreviewUrls
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({ getModelData: vi.fn(() => mockEmbeddingModel) }),
  getTeamModelHandle: async () => ({ getModelData: vi.fn(() => mockEmbeddingModel) })
}));

import handler from '@/pages/api/core/dataset/data/update';
import { Call } from '@test/utils/request';

const dataId = '68ad85a7463006c963799a05';

const buildAuthResult = () => ({
  teamId: 'team-id',
  tmbId: 'tmb-id',
  isRoot: false,
  collection: {
    _id: '68ad85a7463006c963799a07',
    datasetId: 'dataset-id',
    name: 'Collection',
    indexPrefixTitle: true,
    indexSize: 256,
    imageIndex: true,
    type: DatasetCollectionTypeEnum.images,
    dataset: {
      _id: 'dataset-id',
      name: 'Dataset',
      type: 'dataset',
      vectorModel: 'vision-embedding',
      vlmModel: 'vlm-model'
    }
  },
  datasetData: {
    q: 'old question',
    a: 'old answer',
    imageId: 'dataset/team/main.png',
    indexes: [
      {
        type: DatasetDataIndexTypeEnum.custom,
        text: 'old custom',
        dataId: 'custom_old'
      },
      {
        type: DatasetDataIndexTypeEnum.imageEmbedding,
        text: 'dataset/team/main.png',
        dataId: 'image_embedding_old'
      }
    ]
  }
});

describe('PUT /api/core/dataset/data/update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateVectorUsageRecorder.mockReturnValue(vi.fn());
    mockGetAuthorizedModelIds.mockResolvedValue(new Set<string>());
    mockAuthDatasetData.mockResolvedValue(buildAuthResult());
    mockReplaceS3KeysToPreviewUrls.mockImplementation(
      ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
    );
    mockUpdateDatasetDataByIndexes.mockResolvedValue({ tokens: 12 });
    mockUpdateDatasetDataSystemIndexes.mockResolvedValue({ tokens: 0 });
  });

  it('should keep legacy indexes update API compatible while rebuilding system image embedding indexes', async () => {
    const result = await Call(handler, {
      body: {
        dataId,
        q: 'new question',
        a: 'new answer',
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.custom,
            text: 'new custom'
          },
          {
            type: DatasetDataIndexTypeEnum.imageEmbedding,
            text: 'dataset/team/client-should-not-replace.png'
          }
        ]
      }
    });

    expect(mockUpdateDatasetDataByIndexes).toHaveBeenCalledWith({
      recordUsage: expect.any(Function),
      dataId,
      q: 'new question',
      a: 'new answer',
      imageId: 'dataset/team/main.png',
      imageIndex: true,
      indexes: [
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'new custom'
        }
      ],
      model: mockEmbeddingModel,
      indexSize: 256,
      indexPrefix: '# Collection'
    });
    expect(mockUpdateDatasetDataSystemIndexes).not.toHaveBeenCalled();
    expect(mockAddAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [
          {
            type: 'collection',
            id: '68ad85a7463006c963799a07',
            name: 'Collection',
            collectionType: DatasetCollectionTypeEnum.images
          }
        ]
      })
    );
    expect(mockCreateVectorUsageRecorder).toHaveBeenCalledWith({
      datasetId: 'dataset-id',
      teamId: 'team-id',
      tmbId: 'tmb-id',

      model: mockEmbeddingModel
    });
    expect(result).toEqual({
      q: 'new question',
      a: 'new answer'
    });
    expect(mockReplaceS3KeysToPreviewUrls).toHaveBeenCalledTimes(1);
    expect(mockReplaceS3KeysToPreviewUrls.mock.calls[0]?.[0]?.documentQuoteTexts).toEqual([
      'new question',
      'new answer'
    ]);
  });

  it('should pass an explicit empty question to the index update path', async () => {
    await Call(handler, {
      body: {
        dataId,
        q: '',
        a: '',
        indexes: []
      }
    });

    expect(mockUpdateDatasetDataByIndexes).toHaveBeenCalledWith(
      expect.objectContaining({
        dataId,
        q: '',
        a: '',
        imageId: 'dataset/team/main.png',
        imageIndex: true,
        indexes: []
      })
    );
  });

  it('should pass image context when rebuilding generated indexes', async () => {
    await Call(handler, {
      body: {
        dataId,
        q: 'new question ![new](dataset/team/new.png)'
      }
    });

    expect(mockUpdateDatasetDataSystemIndexes).toHaveBeenCalledWith({
      recordUsage: expect.any(Function),
      dataId,
      q: 'new question ![new](dataset/team/new.png)',
      a: 'old answer',
      imageId: 'dataset/team/main.png',
      imageIndex: true,
      model: mockEmbeddingModel,
      indexSize: 256,
      indexPrefix: '# Collection'
    });
    expect(mockUpdateDatasetDataByIndexes).not.toHaveBeenCalled();
  });

  it('should pass datasetId filter to replaceS3KeysToPreviewUrls to prevent signing foreign keys', async () => {
    await Call(handler, {
      body: {
        dataId,
        q: 'question',
        a: 'answer',
        indexes: []
      }
    });

    expect(mockReplaceS3KeysToPreviewUrls).toHaveBeenCalledWith({
      documentQuoteTexts: ['question', 'answer'],
      expiry: { ttlMs: 60 * 60 * 1000 },
      options: expect.objectContaining({
        filter: expect.any(Function)
      })
    });

    const filter = mockReplaceS3KeysToPreviewUrls.mock.calls[0]?.[0]?.options?.filter;
    expect(filter('dataset/dataset-id/image.png')).toBe(true);
    expect(filter('dataset/foreign-dataset/image.png')).toBe(false);
    expect(filter('chat/app/user/chat/image.png')).toBe(false);
  });

  it('persists pure body q and slim single-source metadata without startTime/endTime when updating media chunks', async () => {
    const base = buildAuthResult();
    mockAuthDatasetData.mockResolvedValueOnce({
      ...base,
      collection: {
        ...base.collection,
        type: DatasetCollectionTypeEnum.video,
        imageIndex: false
      },
      datasetData: {
        q: '旧转写正文',
        a: '',
        metadata: {
          startSeconds: 12,
          endSeconds: 45,
          title: '旧章节标题'
        },
        indexes: []
      }
    });

    const result = await Call(handler, {
      body: {
        dataId,
        title: '  新章节标题  ',
        q: '更新后的纯正文内容'
      }
    });

    expect(mockUpdateDatasetDataSystemIndexes).toHaveBeenCalledWith(
      expect.objectContaining({
        dataId,
        q: '更新后的纯正文内容',
        metadata: {
          startSeconds: 12,
          endSeconds: 45,
          title: '新章节标题'
        }
      })
    );
    expect(result).toEqual({
      q: '更新后的纯正文内容',
      metadata: {
        startSeconds: 12,
        endSeconds: 45,
        title: '新章节标题'
      }
    });
  });

  it('clears media metadata.title when title is submitted as empty string while preserving time bounds', async () => {
    const base = buildAuthResult();
    mockAuthDatasetData.mockResolvedValueOnce({
      ...base,
      collection: {
        ...base.collection,
        type: DatasetCollectionTypeEnum.audio,
        imageIndex: false
      },
      datasetData: {
        q: '音频原文',
        a: '',
        metadata: {
          startSeconds: 5,
          endSeconds: 20,
          title: '待清空标题'
        },
        indexes: []
      }
    });

    const result = await Call(handler, {
      body: {
        dataId,
        q: '音频原文',
        title: '   '
      }
    });

    expect(mockUpdateDatasetDataSystemIndexes).toHaveBeenCalledWith(
      expect.objectContaining({
        dataId,
        q: '音频原文',
        metadata: {
          startSeconds: 5,
          endSeconds: 20
        }
      })
    );
    expect(result).toEqual({
      q: '音频原文',
      metadata: {
        startSeconds: 5,
        endSeconds: 20
      }
    });
  });
});
