import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import handler from '@/pages/api/core/dataset/collection/create/media';

const mocks = vi.hoisted(() => ({
  isProVersion: vi.fn(),
  authDatasetCollectionCreate: vi.fn(),
  getDatasetModelAuthContext: vi.fn(),
  getModelData: vi.fn(),
  getFileMetadata: vi.fn(),
  checkDatasetIndexLimit: vi.fn(),
  createCollectionAndInsertData: vi.fn(),
  buildCollectionCreateAuditLog: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/common/system/constants', () => ({
  isProVersion: mocks.isProVersion
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollectionCreate: mocks.authDatasetCollectionCreate
}));
vi.mock('@fastgpt/service/core/dataset/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/dataset/model')>();
  return {
    ...actual,
    getDatasetModelAuthContext: mocks.getDatasetModelAuthContext
  };
});
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: mocks.getFileMetadata
  })
}));
vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: mocks.checkDatasetIndexLimit
}));
vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  createCollectionAndInsertData: mocks.createCollectionAndInsertData
}));
vi.mock('@fastgpt/service/core/dataset/audit/collection', () => ({
  buildCollectionCreateAuditLog: mocks.buildCollectionCreateAuditLog
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog
}));

const DATASET_ID = '507f1f77bcf86cd799439011';
const COLLECTION_ID = '507f1f77bcf86cd799439022';
const AUDIO_MODEL_ID = '507f1f77bcf86cd799439031';
const VIDEO_MODEL_ID = '507f1f77bcf86cd799439032';

describe('POST /api/core/dataset/collection/create/media', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isProVersion.mockReturnValue(true);
    mocks.authDatasetCollectionCreate.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      isRoot: false,
      dataset: {
        _id: DATASET_ID,
        name: 'Media KB',
        type: DatasetTypeEnum.dataset,
        audioModelId: AUDIO_MODEL_ID,
        videoModelId: VIDEO_MODEL_ID
      }
    });
    mocks.getDatasetModelAuthContext.mockResolvedValue({
      modelHandle: { getModelData: mocks.getModelData },
      authorizedIds: new Set([AUDIO_MODEL_ID, VIDEO_MODEL_ID])
    });
    mocks.getModelData.mockReturnValue({ modelId: VIDEO_MODEL_ID });
    mocks.getFileMetadata.mockResolvedValue({
      filename: 'release-demo.mp4',
      extension: 'mp4',
      contentType: 'video/mp4',
      contentLength: 1024
    });
    mocks.checkDatasetIndexLimit.mockResolvedValue(undefined);
    mocks.createCollectionAndInsertData.mockResolvedValue({
      collectionId: COLLECTION_ID,
      results: { insertLen: 0 }
    });
    mocks.buildCollectionCreateAuditLog.mockResolvedValue({ event: 'create' });
    mocks.addAuditLog.mockResolvedValue(undefined);
  });

  it('rejects requests on community edition', async () => {
    mocks.isProVersion.mockReturnValue(false);
    const { req, res } = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: `dataset/${DATASET_ID}/demo.mp4`,
        type: DatasetCollectionTypeEnum.video
      }
    });

    await expect(handler(req, res)).rejects.toBe(CommonErrEnum.unAuthFile);
    expect(mocks.authDatasetCollectionCreate).not.toHaveBeenCalled();
  });

  it('rejects non-generic dataset types (e.g. websiteDataset)', async () => {
    mocks.authDatasetCollectionCreate.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      isRoot: false,
      dataset: {
        _id: DATASET_ID,
        name: 'Website KB',
        type: DatasetTypeEnum.websiteDataset,
        videoModelId: VIDEO_MODEL_ID
      }
    });
    const { req, res } = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: `dataset/${DATASET_ID}/demo.mp4`,
        type: DatasetCollectionTypeEnum.video
      }
    });

    await expect(handler(req, res)).rejects.toBe(CommonErrEnum.invalidParams);
    expect(mocks.createCollectionAndInsertData).not.toHaveBeenCalled();
  });

  it('rejects cross-dataset S3 keys before reading file metadata', async () => {
    const { req, res } = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: 'dataset/507f1f77bcf86cd799439099/demo.mp4',
        type: DatasetCollectionTypeEnum.video
      }
    });

    await expect(handler(req, res)).rejects.toBe(CommonErrEnum.unAuthFileKey);
    expect(mocks.getFileMetadata).not.toHaveBeenCalled();
  });

  it('enforces 1-to-1 model check and extension match for audio vs video collections', async () => {
    const { req, res } = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: `dataset/${DATASET_ID}/demo.mp4`,
        type: DatasetCollectionTypeEnum.audio
      }
    });

    await expect(handler(req, res)).rejects.toBe(S3ErrEnum.invalidUploadFileType);
    expect(mocks.getModelData).toHaveBeenCalledWith(
      { modelId: AUDIO_MODEL_ID },
      expect.objectContaining({ type: 'llm', audio: true })
    );
    expect(mocks.createCollectionAndInsertData).not.toHaveBeenCalled();
  });

  it('creates an independent video collection with chunk mode and logs audit', async () => {
    const fileId = `dataset/${DATASET_ID}/release-demo.mp4`;
    const { req, res } = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId,
        type: DatasetCollectionTypeEnum.video
      }
    });

    const result = await handler(req, res);
    expect(result).toEqual({
      collectionId: COLLECTION_ID,
      results: { insertLen: 0 }
    });
    expect(mocks.getModelData).toHaveBeenCalledWith(
      { modelId: VIDEO_MODEL_ID },
      expect.objectContaining({ type: 'llm', video: true })
    );
    expect(mocks.createCollectionAndInsertData).toHaveBeenCalledWith(
      expect.objectContaining({
        createCollectionParams: expect.objectContaining({
          datasetId: DATASET_ID,
          type: DatasetCollectionTypeEnum.video,
          name: 'release-demo.mp4',
          fileId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          autoIndexes: false,
          imageIndex: false
        })
      })
    );
    expect(mocks.addAuditLog).toHaveBeenCalled();
  });

  it('rejects oversized audio (>100MB) and video (>200MB) files with entityTooLarge', async () => {
    mocks.getFileMetadata.mockResolvedValueOnce({
      filename: 'huge.mp3',
      extension: 'mp3',
      contentType: 'audio/mpeg',
      contentLength: 101 * 1024 * 1024
    });
    const audioCtx = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: `dataset/${DATASET_ID}/huge.mp3`,
        type: DatasetCollectionTypeEnum.audio
      }
    });
    await expect(handler(audioCtx.req, audioCtx.res)).rejects.toBe(S3ErrEnum.entityTooLarge);

    mocks.getFileMetadata.mockResolvedValueOnce({
      filename: 'huge.mp4',
      extension: 'mp4',
      contentType: 'video/mp4',
      contentLength: 201 * 1024 * 1024
    });
    const videoCtx = createNextHttpContext({
      body: {
        datasetId: DATASET_ID,
        fileId: `dataset/${DATASET_ID}/huge.mp4`,
        type: DatasetCollectionTypeEnum.video
      }
    });
    await expect(handler(videoCtx.req, videoCtx.res)).rejects.toBe(S3ErrEnum.entityTooLarge);
    expect(mocks.createCollectionAndInsertData).not.toHaveBeenCalled();
  });
});
