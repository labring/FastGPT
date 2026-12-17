import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';
import handler from '@/pages/api/core/dataset/file/presignDatasetFilePostUrl';

const mocks = vi.hoisted(() => ({
  isProVersion: vi.fn(),
  authDataset: vi.fn(),
  getTeamModelHandle: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  getModelData: vi.fn(),
  getTeamPlanStatus: vi.fn(),
  assertUploadRateLimit: vi.fn(),
  createUploadDatasetFileURL: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/common/system/constants', () => ({
  isProVersion: mocks.isProVersion
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mocks.authDataset
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.getAuthorizedModelIds
}));
vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: mocks.getTeamPlanStatus
}));
vi.mock('@fastgpt/service/common/rateLimit/interface/upload', () => ({
  assertUploadRateLimit: mocks.assertUploadRateLimit
}));
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({ createUploadDatasetFileURL: mocks.createUploadDatasetFileURL })
}));

describe('presignDatasetFilePostUrl upload limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.feConfigs = {
      ...global.feConfigs,
      limit: { ...global.feConfigs?.limit, uploadFileMaxSize: 1000, uploadFileMaxAmount: 1000 }
    };
    mocks.isProVersion.mockReturnValue(true);
    mocks.authDataset.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      userId: 'user-1',
      isRoot: false,
      dataset: {
        type: DatasetTypeEnum.dataset,
        audioModelId: '507f1f77bcf86cd799439031',
        videoModelId: '507f1f77bcf86cd799439032'
      }
    });
    mocks.getTeamModelHandle.mockResolvedValue({ getModelData: mocks.getModelData });
    mocks.getAuthorizedModelIds.mockResolvedValue(
      new Set(['507f1f77bcf86cd799439031', '507f1f77bcf86cd799439032'])
    );
    mocks.getModelData.mockReturnValue({ modelId: '507f1f77bcf86cd799439031' });
    mocks.getTeamPlanStatus.mockResolvedValue({
      standard: { maxUploadFileSize: 0, maxUploadFileCount: 0 }
    });
    mocks.createUploadDatasetFileURL.mockImplementation(async ({ maxFileSize }) => ({
      uploadMode: 'single',
      url: 'https://storage.example.com/upload',
      previewUrl: 'https://storage.example.com/preview',
      key: 'dataset/file.pdf',
      headers: {},
      maxSize: maxFileSize * 1024 ** 2
    }));
  });

  it.each([
    { maxUploadFileSize: 0, maxUploadFileCount: 0, expectedSize: 1000, expectedCount: 1000 },
    { maxUploadFileSize: 20, maxUploadFileCount: 2, expectedSize: 20, expectedCount: 2 }
  ])('uses the same limits for validation and response: %j', async (plan) => {
    mocks.getTeamPlanStatus.mockResolvedValue({ standard: plan });
    const { req, res } = createNextHttpContext({
      body: { filename: 'file.pdf', datasetId: '507f1f77bcf86cd799439011', size: 1024 }
    });
    const result: unknown = await handler(req, res);
    expect(mocks.assertUploadRateLimit).toHaveBeenCalledWith({
      identity: 'user-1',
      limit: plan.expectedCount
    });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ maxFileSize: plan.expectedSize })
    );
    expect(result).toMatchObject({ maxSize: plan.expectedSize * 1024 ** 2 });
  });

  it('blocks audio/video presign on community edition', async () => {
    mocks.isProVersion.mockReturnValue(false);
    const { req, res } = createNextHttpContext({
      body: {
        filename: 'demo.mp4',
        datasetId: '507f1f77bcf86cd799439011',
        size: 1024,
        fileCategory: 'video'
      }
    });

    await expect(handler(req, res)).rejects.toBe(CommonErrEnum.unAuthFile);
    expect(mocks.createUploadDatasetFileURL).not.toHaveBeenCalled();
  });

  it('rejects audio/video presign on non-generic dataset types', async () => {
    mocks.authDataset.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      userId: 'user-1',
      isRoot: false,
      dataset: {
        type: DatasetTypeEnum.apiDataset,
        audioModelId: '507f1f77bcf86cd799439031'
      }
    });
    const { req, res } = createNextHttpContext({
      body: {
        filename: 'meeting.mp3',
        datasetId: '507f1f77bcf86cd799439011',
        size: 1024,
        fileCategory: 'audio'
      }
    });

    await expect(handler(req, res)).rejects.toBe(CommonErrEnum.invalidParams);
    expect(mocks.createUploadDatasetFileURL).not.toHaveBeenCalled();
  });

  it('validates the matching media model slot and forwards fileCategory to S3', async () => {
    const { req, res } = createNextHttpContext({
      body: {
        filename: 'meeting.mp3',
        datasetId: '507f1f77bcf86cd799439011',
        size: 2048,
        fileCategory: 'audio'
      }
    });

    const result: unknown = await handler(req, res);
    expect(mocks.getModelData).toHaveBeenCalledWith(
      { modelId: '507f1f77bcf86cd799439031' },
      expect.objectContaining({ type: 'llm', audio: true })
    );
    expect(mocks.assertUploadRateLimit).toHaveBeenCalledWith({
      identity: 'user-1',
      limit: 10
    });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ fileCategory: 'audio', filename: 'meeting.mp3', maxFileSize: 100 })
    );
    expect(result).toMatchObject({ maxSize: 100 * 1024 ** 2 });
  });

  it('applies independent 200MB / 10 files limits for video regardless of document plan limits', async () => {
    mocks.getTeamPlanStatus.mockResolvedValue({
      standard: { maxUploadFileSize: 50, maxUploadFileCount: 5 }
    });
    const { req, res } = createNextHttpContext({
      body: {
        filename: 'demo.mp4',
        datasetId: '507f1f77bcf86cd799439011',
        size: 1024,
        fileCategory: 'video'
      }
    });

    const videoRes: unknown = await handler(req, res);
    expect(mocks.getTeamPlanStatus).not.toHaveBeenCalled();
    expect(mocks.assertUploadRateLimit).toHaveBeenCalledWith({
      identity: 'user-1',
      limit: 10
    });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ fileCategory: 'video', maxFileSize: 200 })
    );
    expect(videoRes).toMatchObject({ maxSize: 200 * 1024 ** 2 });
  });
});
