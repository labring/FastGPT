import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  ApiRequestInputParseError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

const {
  mockParseHeaderCert,
  mockResolveMultipleFormData,
  mockClearDiskTempFiles,
  mockAuthDatasetCollectionCreate,
  mockCheckDatasetIndexLimit,
  mockAssertUploadRateLimit,
  mockGetTeamFileUploadLimits,
  mockReadFile,
  mockGetFileS3Key,
  mockUploadImage2S3Bucket,
  mockCreateCollectionAndInsertData,
  mockGetDatasetImageIndexCapability,
  mockGetDatasetEmbeddingModel,
  mockGetDatasetVlmModel,
  mockGetAuthorizedModelIds
} = vi.hoisted(() => ({
  mockParseHeaderCert: vi.fn(),
  mockResolveMultipleFormData: vi.fn(),
  mockClearDiskTempFiles: vi.fn(),
  mockAuthDatasetCollectionCreate: vi.fn(),
  mockCheckDatasetIndexLimit: vi.fn(),
  mockAssertUploadRateLimit: vi.fn(),
  mockGetTeamFileUploadLimits: vi.fn(),
  mockReadFile: vi.fn(),
  mockGetFileS3Key: {
    dataset: vi.fn()
  },
  mockUploadImage2S3Bucket: vi.fn(),
  mockCreateCollectionAndInsertData: vi.fn(),
  mockGetDatasetImageIndexCapability: vi.fn(),
  mockGetDatasetEmbeddingModel: vi.fn(),
  mockGetDatasetVlmModel: vi.fn(),
  mockGetAuthorizedModelIds: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: any) => handler
}));

vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveMultipleFormData: mockResolveMultipleFormData,
    clearDiskTempFiles: mockClearDiskTempFiles
  }
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: mockParseHeaderCert
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollectionCreate: mockAuthDatasetCollectionCreate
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

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: mockCheckDatasetIndexLimit
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/upload', () => ({
  assertUploadRateLimit: mockAssertUploadRateLimit
}));

vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamFileUploadLimits: mockGetTeamFileUploadLimits
}));

vi.mock('node:fs', () => ({
  default: {
    promises: {
      readFile: mockReadFile
    }
  },
  promises: {
    readFile: mockReadFile
  }
}));

vi.mock('@fastgpt/service/common/s3/utils', () => ({
  getFileS3Key: mockGetFileS3Key,
  uploadImage2S3Bucket: mockUploadImage2S3Bucket
}));

vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  createCollectionAndInsertData: mockCreateCollectionAndInsertData
}));

const mockModelHandle = {
  getModelData: (
    reference: unknown,
    options?: { type?: string; vision?: boolean; optional?: boolean }
  ) =>
    options?.vision
      ? mockGetDatasetVlmModel(reference, options)
      : mockGetDatasetEmbeddingModel(reference, options)
};
const authorizedIds = new Set<string>();

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => mockModelHandle,
  getTeamModelHandle: async () => mockModelHandle
}));

vi.mock('@fastgpt/service/core/dataset/utils', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    getDatasetImageIndexCapability: mockGetDatasetImageIndexCapability
  };
});

import handler from '@/pages/api/core/dataset/collection/create/images';

const pngBuffer = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const datasetId = '68ad85a7463006c963799a07';
const parentId = '68ad85a7463006c963799a08';

describe('POST /api/core/dataset/collection/create/images', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseHeaderCert.mockImplementation(async ({ req }: { req: Record<string, unknown> }) => {
      if (!req?.auth) {
        return Promise.reject(new Error('unAuthorization'));
      }
      return req.auth;
    });
    mockGetAuthorizedModelIds.mockResolvedValue(authorizedIds);
    mockResolveMultipleFormData.mockResolvedValue({
      data: {
        parentId,
        datasetId,
        collectionName: 'Native image embedding collection',
        tags: [{ tag: 'score', value: 10 }]
      },
      fileMetadata: [
        {
          path: '/tmp/cat.png',
          filename: 'cat.png',
          mimetype: 'image/png'
        }
      ]
    });
    mockAuthDatasetCollectionCreate.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      dataset: {
        _id: datasetId,
        vectorModel: 'vision-embedding',
        agentModel: 'gpt-5'
      }
    });
    mockGetDatasetImageIndexCapability.mockReturnValue({
      availableVlmModel: undefined,
      supportVlm: false,
      supportImageEmbedding: true,
      supportImageIndex: true
    });
    mockGetDatasetEmbeddingModel.mockReturnValue({
      modelId: '68ad85a7463006c963799a09',
      name: 'vision-embedding',
      model: 'vision-embedding'
    });
    mockGetDatasetVlmModel.mockReturnValue(undefined);
    mockGetTeamFileUploadLimits.mockResolvedValue({
      maxUploadFileCount: 10,
      maxUploadFileSize: 50
    });
    mockReadFile.mockResolvedValue(pngBuffer);
    mockGetFileS3Key.dataset.mockReturnValue({ fileKey: 'dataset/team/cat.png' });
    mockUploadImage2S3Bucket.mockResolvedValue('dataset/team/cat.png');
    mockCreateCollectionAndInsertData.mockResolvedValue({
      collectionId: 'collection-id',
      results: {
        insertLen: 1
      }
    });
  });

  const defaultAuth = {
    teamId: 'team-id',
    tmbId: 'tmb-id',
    userId: 'user-id',
    isRoot: false
  };

  const invokeHandler = async (
    req: Record<string, unknown> = { method: 'POST', auth: defaultAuth }
  ): Promise<unknown> => Reflect.apply(handler, undefined, [req]);

  it('rejects non-POST requests with 405 before parsing multipart form data', async () => {
    await expect(invokeHandler({ method: 'GET', auth: defaultAuth })).rejects.toMatchObject({
      name: ApiHttpError.name,
      statusCode: 405,
      message: 'Method not allowed'
    });
    expect(mockResolveMultipleFormData).not.toHaveBeenCalled();
    expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated POST requests before parsing multipart form data', async () => {
    await expect(invokeHandler({ method: 'POST' })).rejects.toThrow('unAuthorization');
    expect(mockResolveMultipleFormData).not.toHaveBeenCalled();
    expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
  });

  it('should create an image collection with chunk training when only native image embedding is available', async () => {
    const result = await invokeHandler();

    expect(result).toEqual({
      collectionId: 'collection-id',
      results: {
        insertLen: 1
      }
    });
    expect(mockCreateCollectionAndInsertData).toHaveBeenCalledWith({
      dataset: {
        _id: datasetId,
        vectorModel: 'vision-embedding',
        agentModel: 'gpt-5'
      },
      imageIds: ['dataset/team/cat.png'],
      modelAuthContext: { modelHandle: mockModelHandle, authorizedIds },
      memberWriteCheckMode: 'active',
      createCollectionParams: {
        parentId,
        teamId: 'team-id',
        tmbId: 'tmb-id',
        datasetId,
        type: DatasetCollectionTypeEnum.images,
        name: 'Native image embedding collection',
        tags: [{ tag: 'score', value: 10 }],
        trainingType: DatasetCollectionDataProcessModeEnum.chunk
      }
    });
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
      buffer: pngBuffer,
      uploadKey: 'dataset/team/cat.png',
      mimetype: 'image/png',
      filename: 'cat.png',
      expiredTime: expect.any(Date)
    });
    expect(mockUploadImage2S3Bucket.mock.calls[0][1]).not.toHaveProperty('base64Img');
    expect(mockGetTeamFileUploadLimits).toHaveBeenCalledExactlyOnceWith('team-id');
    expect(mockAssertUploadRateLimit).toHaveBeenCalledWith({
      identity: 'tmb-id',
      limit: 10,
      increment: 1
    });
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png']);
  });

  it('charges the member for the whole batch before uploading either file', async () => {
    const files = ['cat.png', 'dog.png'].map((filename) => ({
      filename,
      path: `/tmp/${filename}`,
      mimetype: 'image/png'
    }));
    mockResolveMultipleFormData.mockResolvedValueOnce({
      data: { datasetId, parentId, collectionName: 'Images' },
      fileMetadata: files
    });
    const error = new Error('Upload limit exceeded');
    mockAssertUploadRateLimit.mockRejectedValueOnce(error);

    await expect(invokeHandler()).rejects.toBe(error);
    expect(mockGetTeamFileUploadLimits).toHaveBeenCalledExactlyOnceWith('team-id');
    expect(mockAssertUploadRateLimit).toHaveBeenCalledExactlyOnceWith({
      identity: 'tmb-id',
      limit: 10,
      increment: 2
    });
    expect(mockUploadImage2S3Bucket).not.toHaveBeenCalled();
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png', '/tmp/dog.png']);
  });

  it('rejects empty image files', async () => {
    mockReadFile.mockResolvedValueOnce(Buffer.alloc(0));

    await expect(invokeHandler()).rejects.toThrow('EmptyUploadFile');
    expect(mockUploadImage2S3Bucket).not.toHaveBeenCalled();
    expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['blank', '   ']
  ])(
    'rejects %s collectionName with ApiRequestInputParseError before auth or creation',
    async (_label, collectionName) => {
      mockResolveMultipleFormData.mockResolvedValueOnce({
        data: {
          parentId,
          datasetId,
          ...(collectionName !== undefined ? { collectionName } : {}),
          tags: [{ tag: 'score', value: 10 }]
        },
        fileMetadata: [
          {
            path: '/tmp/cat.png',
            filename: 'cat.png',
            mimetype: 'image/png'
          }
        ]
      });

      const caught: unknown = await invokeHandler().catch((err) => err);

      expect(caught).toBeInstanceOf(ApiRequestInputParseError);
      if (!(caught instanceof ApiRequestInputParseError)) {
        throw new Error('Expected ApiRequestInputParseError');
      }
      expect(getZodParseErrorInputSource(caught)).toEqual({ inputSource: 'body' });
      expect(caught.cause).toBeInstanceOf(ZodError);
      expect(caught.cause.issues[0]?.path).toEqual(['collectionName']);
      expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
      expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png']);
    }
  );

  it('trims surrounding whitespace from collectionName', async () => {
    mockResolveMultipleFormData.mockResolvedValueOnce({
      data: {
        parentId,
        datasetId,
        collectionName: '  Trimmed image collection  ',
        tags: [{ tag: 'score', value: 10 }]
      },
      fileMetadata: [
        {
          path: '/tmp/cat.png',
          filename: 'cat.png',
          mimetype: 'image/png'
        }
      ]
    });

    await invokeHandler();

    expect(mockCreateCollectionAndInsertData).toHaveBeenCalledWith(
      expect.objectContaining({
        createCollectionParams: expect.objectContaining({
          name: 'Trimmed image collection'
        })
      })
    );
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png']);
  });

  it.each([
    ['empty', ''],
    ['malformed', 'bad-id']
  ])(
    'rejects %s datasetId with ApiRequestInputParseError before auth or creation',
    async (_label, invalidDatasetId) => {
      mockResolveMultipleFormData.mockResolvedValueOnce({
        data: {
          parentId,
          datasetId: invalidDatasetId,
          collectionName: 'Valid image collection',
          tags: [{ tag: 'score', value: 10 }]
        },
        fileMetadata: [
          {
            path: '/tmp/cat.png',
            filename: 'cat.png',
            mimetype: 'image/png'
          }
        ]
      });

      const caught: unknown = await invokeHandler().catch((err) => err);

      expect(caught).toBeInstanceOf(ApiRequestInputParseError);
      if (!(caught instanceof ApiRequestInputParseError)) {
        throw new Error('Expected ApiRequestInputParseError');
      }
      expect(getZodParseErrorInputSource(caught)).toEqual({ inputSource: 'body' });
      expect(caught.cause).toBeInstanceOf(ZodError);
      expect(caught.cause.issues[0]?.path).toEqual(['datasetId']);
      expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
      expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png']);
    }
  );

  it('rejects read-only externalDataset at authDatasetCollectionCreate before upload rate limit, index limit, model lookup or S3 upload', async () => {
    mockAuthDatasetCollectionCreate.mockRejectedValueOnce(
      new UserConfigError('External datasets are read-only', 'dataset:external_dataset_readonly')
    );

    await expect(invokeHandler()).rejects.toMatchObject({
      name: UserConfigError.name,
      displayMessage: 'dataset:external_dataset_readonly'
    });
    expect(mockAssertUploadRateLimit).not.toHaveBeenCalled();
    expect(mockCheckDatasetIndexLimit).not.toHaveBeenCalled();
    expect(mockGetDatasetEmbeddingModel).not.toHaveBeenCalled();
    expect(mockUploadImage2S3Bucket).not.toHaveBeenCalled();
    expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/cat.png']);
  });
});
