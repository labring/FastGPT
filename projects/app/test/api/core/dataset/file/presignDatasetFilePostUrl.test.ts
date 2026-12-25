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
  createUploadDatasetFileURL: vi.fn(),
  isDatasetMediaParseInlineMode: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/common/system/constants', () => ({ isProVersion: mocks.isProVersion }));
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
vi.mock('@fastgpt/service/core/dataset/mediaParse', () => ({
  isDatasetMediaParseInlineMode: mocks.isDatasetMediaParseInlineMode
}));

const DATASET_ID = '507f1f77bcf86cd799439011';
const AUDIO_MODEL_ID = '507f1f77bcf86cd799439031';
const VIDEO_MODEL_ID = '507f1f77bcf86cd799439032';

const invoke = (body: Record<string, unknown>) => {
  const { req, res } = createNextHttpContext({
    body: { datasetId: DATASET_ID, size: 1024, ...body }
  });
  return handler(req, res);
};

describe('presignDatasetFilePostUrl upload limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.feConfigs = {
      ...global.feConfigs,
      limit: { ...global.feConfigs?.limit, uploadFileMaxSize: 1000, uploadFileMaxAmount: 1000 }
    };
    mocks.isProVersion.mockReturnValue(true);
    mocks.isDatasetMediaParseInlineMode.mockReturnValue(false);
    mocks.authDataset.mockResolvedValue({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      userId: 'user-1',
      isRoot: false,
      dataset: {
        type: DatasetTypeEnum.dataset,
        audioModelId: AUDIO_MODEL_ID,
        videoModelId: VIDEO_MODEL_ID
      }
    });
    mocks.getTeamModelHandle.mockResolvedValue({ getModelData: mocks.getModelData });
    mocks.getAuthorizedModelIds.mockResolvedValue(new Set([AUDIO_MODEL_ID, VIDEO_MODEL_ID]));
    mocks.getModelData.mockReturnValue({ modelId: AUDIO_MODEL_ID });
    mocks.getTeamPlanStatus.mockResolvedValue({
      standard: { maxUploadFileSize: 0, maxUploadFileCount: 0 }
    });
    mocks.createUploadDatasetFileURL.mockImplementation(async ({ maxFileSize }) => ({
      uploadMode: 'single',
      url: 'https://storage.example.com/upload',
      headers: {},
      fields: {},
      key: 'dataset/file.pdf',
      previewUrl: 'https://storage.example.com/preview',
      maxSize: maxFileSize * 1024 ** 2
    }));
  });

  it.each([
    { maxUploadFileSize: 0, maxUploadFileCount: 0, expectedSize: 1000, expectedCount: 1000 },
    { maxUploadFileSize: 20, maxUploadFileCount: 2, expectedSize: 20, expectedCount: 2 }
  ])('uses the same limits for validation and response: %j', async (plan) => {
    mocks.getTeamPlanStatus.mockResolvedValue({ standard: plan });
    const result = await invoke({ filename: 'file.pdf' });
    expect(mocks.assertUploadRateLimit).toHaveBeenCalledWith({
      identity: 'user-1',
      limit: plan.expectedCount
    });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ maxFileSize: plan.expectedSize })
    );
    expect(result).toMatchObject({ maxSize: plan.expectedSize * 1024 ** 2 });
  });

  it('blocks media presign on community edition and non-generic datasets', async () => {
    mocks.isProVersion.mockReturnValueOnce(false);
    await expect(invoke({ filename: 'demo.mp4', fileCategory: 'video' })).rejects.toBe(
      CommonErrEnum.unAuthFile
    );

    mocks.authDataset.mockResolvedValueOnce({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      userId: 'user-1',
      isRoot: false,
      dataset: { type: DatasetTypeEnum.apiDataset, audioModelId: AUDIO_MODEL_ID }
    });
    await expect(invoke({ filename: 'meeting.mp3', fileCategory: 'audio' })).rejects.toBe(
      CommonErrEnum.invalidParams
    );
    expect(mocks.createUploadDatasetFileURL).not.toHaveBeenCalled();
  });

  it.each([
    {
      fileCategory: 'audio' as const,
      filename: 'meeting.mp3',
      modelId: AUDIO_MODEL_ID,
      maxFileSize: 100
    },
    {
      fileCategory: 'video' as const,
      filename: 'demo.mp4',
      modelId: VIDEO_MODEL_ID,
      maxFileSize: 200
    }
  ])(
    'validates matching model slot and applies independent $maxFileSize MB / 10 files limit for $fileCategory',
    async ({ fileCategory, filename, modelId, maxFileSize }) => {
      mocks.getTeamPlanStatus.mockResolvedValue({
        standard: { maxUploadFileSize: 50, maxUploadFileCount: 5 }
      });
      const result = await invoke({ filename, fileCategory });
      expect(mocks.getTeamPlanStatus).not.toHaveBeenCalled();
      expect(mocks.getModelData).toHaveBeenCalledWith(
        { modelId },
        expect.objectContaining({ type: 'llm', [fileCategory]: true })
      );
      expect(mocks.assertUploadRateLimit).toHaveBeenCalledWith({ identity: 'user-1', limit: 10 });
      expect(mocks.createUploadDatasetFileURL).toHaveBeenCalledWith(
        expect.objectContaining({ fileCategory, filename, maxFileSize })
      );
      expect(result).toMatchObject({ maxSize: maxFileSize * 1024 ** 2 });
    }
  );

  it('tightens presign maxFileSize to 50 MiB for audio and video when Base64 inline mode is active', async () => {
    mocks.isDatasetMediaParseInlineMode.mockReturnValue(true);

    const audioRes = await invoke({ filename: 'meeting.mp3', fileCategory: 'audio' });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileCategory: 'audio', maxFileSize: 50 })
    );
    expect(audioRes).toMatchObject({ maxSize: 50 * 1024 ** 2 });

    const videoRes = await invoke({ filename: 'demo.mp4', fileCategory: 'video' });
    expect(mocks.createUploadDatasetFileURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileCategory: 'video', maxFileSize: 50 })
    );
    expect(videoRes).toMatchObject({ maxSize: 50 * 1024 ** 2 });
  });
});
