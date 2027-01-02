import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { Call } from '@test/utils/request';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  getModelPresetStatus: vi.fn(),
  syncModelPresetsFromMarketplace: vi.fn(),
  uploadModelPresetPackages: vi.fn(),
  resolveMultipleFormData: vi.fn(),
  clearDiskTempFiles: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/core/ai/model/preset/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/preset/service')>();
  return {
    ...actual,
    getModelPresetStatus: mocks.getModelPresetStatus,
    syncModelPresetsFromMarketplace: mocks.syncModelPresetsFromMarketplace,
    uploadModelPresetPackages: mocks.uploadModelPresetPackages
  };
});

vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveMultipleFormData: mocks.resolveMultipleFormData,
    clearDiskTempFiles: mocks.clearDiskTempFiles
  }
}));

import statusHandler from '@/pages/api/core/ai/model/preset/status';
import syncHandler from '@/pages/api/core/ai/model/preset/sync';
import uploadHandler from '@/pages/api/core/ai/model/preset/upload';

const tempZipPath = '/virtual-model-preset-upload/fastgpt-model-presets.zip';
const originalReadFileSync = fs.readFileSync;

describe('model preset admin API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath, options) => {
      if (filePath === tempZipPath) return Buffer.from('zip-binary');
      return originalReadFileSync(filePath, options);
    });
    mocks.authSystemAdmin.mockResolvedValue({
      userId: 'root-user-id',
      teamId: 'root-team-id',
      tmbId: 'root-tmb-id',
      isRoot: true
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('E7: rejects non-root users with unAuthorization on status, sync, and upload routes', async () => {
    mocks.authSystemAdmin.mockRejectedValue(ERROR_ENUM.unAuthorization);

    const statusRes = await Call(statusHandler, { method: 'GET' });
    const syncRes = await Call(syncHandler, { method: 'POST' });
    const uploadRes = await Call(uploadHandler, { method: 'POST' });

    expect(statusRes.error).toBe(ERROR_ENUM.unAuthorization);
    expect(syncRes.error).toBe(ERROR_ENUM.unAuthorization);
    expect(uploadRes.error).toBe(ERROR_ENUM.unAuthorization);
    expect(mocks.getModelPresetStatus).not.toHaveBeenCalled();
    expect(mocks.syncModelPresetsFromMarketplace).not.toHaveBeenCalled();
    expect(mocks.resolveMultipleFormData).not.toHaveBeenCalled();
  });

  it('returns model preset status for root admin on GET /preset/status', async () => {
    mocks.getModelPresetStatus.mockResolvedValue({
      updatedAt: '2026-12-29T03:15:00.000Z',
      modelCount: 402,
      providerCount: 38,
      marketplaceEnabled: true,
      marketplaceReachable: true
    });

    const res = await Call(statusHandler, { method: 'GET' });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      updatedAt: '2026-12-29T03:15:00.000Z',
      modelCount: 402,
      providerCount: 38,
      marketplaceEnabled: true,
      marketplaceReachable: true
    });
  });

  it('triggers manual marketplace sync with audit actor on POST /preset/sync', async () => {
    mocks.syncModelPresetsFromMarketplace.mockResolvedValue({
      status: 'updated',
      updatedProviders: ['OpenAI'],
      modelCount: 405,
      providerCount: 38,
      updatedAt: '2026-12-29T03:20:00.000Z'
    });

    const res = await Call(syncHandler, { method: 'POST' });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      status: 'updated',
      updatedProviders: ['OpenAI'],
      modelCount: 405,
      providerCount: 38,
      updatedAt: '2026-12-29T03:20:00.000Z'
    });
    expect(mocks.syncModelPresetsFromMarketplace).toHaveBeenCalledWith({
      trigger: 'manual',
      marketplaceEnabled: expect.any(Boolean),
      audit: {
        userId: 'root-user-id',
        teamId: 'root-team-id',
        tmbId: 'root-tmb-id'
      }
    });
  });

  it('uploads preset zip/pkg files, returns 200, and always clears disk temp files', async () => {
    mocks.resolveMultipleFormData.mockResolvedValue({
      data: {},
      fileMetadata: [
        {
          path: tempZipPath,
          mimetype: 'application/zip',
          originalname: encodeURIComponent('fastgpt-model-presets.zip')
        }
      ]
    });
    mocks.uploadModelPresetPackages.mockResolvedValue({
      updatedProviders: ['OpenAI', 'DeepSeek'],
      modelCount: 410,
      providerCount: 39,
      updatedAt: '2026-12-29T03:30:00.000Z'
    });

    const res = await Call(uploadHandler, { method: 'POST' });

    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      updatedProviders: ['OpenAI', 'DeepSeek'],
      modelCount: 410,
      providerCount: 39,
      updatedAt: '2026-12-29T03:30:00.000Z'
    });
    expect(mocks.uploadModelPresetPackages).toHaveBeenCalledWith({
      files: [
        {
          filename: 'fastgpt-model-presets.zip',
          buffer: Buffer.from('zip-binary'),
          mimetype: 'application/zip'
        }
      ],
      audit: {
        userId: 'root-user-id',
        teamId: 'root-team-id',
        tmbId: 'root-tmb-id'
      }
    });
    expect(mocks.clearDiskTempFiles).toHaveBeenCalledWith([tempZipPath]);
  });

  it('E4: returns 400 and cleans temp files when uploaded package is invalid or rejected', async () => {
    mocks.resolveMultipleFormData.mockResolvedValue({
      data: {},
      fileMetadata: [
        {
          path: tempZipPath,
          mimetype: 'application/zip',
          originalname: 'broken.zip'
        }
      ]
    });
    mocks.uploadModelPresetPackages.mockRejectedValue(
      new ApiHttpError(400, 'Invalid preset package')
    );

    const res = await Call(uploadHandler, { method: 'POST' });

    expect(res.error).toEqual(new ApiHttpError(400, 'Invalid preset package'));
    expect(mocks.clearDiskTempFiles).toHaveBeenCalledWith([tempZipPath]);
  });

  it('rejects unsupported HTTP methods with 405', async () => {
    const statusRes = await Call(statusHandler, { method: 'POST' });
    const syncRes = await Call(syncHandler, { method: 'GET' });
    const uploadRes = await Call(uploadHandler, { method: 'GET' });

    expect(statusRes.error).toMatchObject({ statusCode: 405 });
    expect(syncRes.error).toMatchObject({ statusCode: 405 });
    expect(uploadRes.error).toMatchObject({ statusCode: 405 });
  });
});
