import { createNextHttpContext } from '@test/utils/httpFixture';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { jsonRes } from '@fastgpt/service/common/response';

const mocks = vi.hoisted(() => ({
  getLocale: vi.fn(),
  authUserPer: vi.fn(),
  resolveMultipleFormData: vi.fn(),
  clearDiskTempFiles: vi.fn()
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: mocks.authUserPer
}));

vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveMultipleFormData: mocks.resolveMultipleFormData,
    clearDiskTempFiles: mocks.clearDiskTempFiles
  }
}));

import handler from '@/pages/api/core/plugin/team/pkg/upload';

const mockJsonRes = vi.mocked(jsonRes);

describe('upload team plugin package handler', () => {
  const originalFeConfigs = global.feConfigs;

  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    mocks.getLocale.mockReturnValue('zh');
    global.feConfigs = {
      ...global.feConfigs,
      enable_team_plugin_upload: true
    } as any;
    mockJsonRes.mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.feConfigs = originalFeConfigs;
  });

  it('returns forbidden before reading an uploaded package when installation is disabled', async () => {
    const req = { method: 'POST', headers: {} } as any;
    const res = {} as any;

    await handler(req, res);

    expect(mockJsonRes).toHaveBeenCalledWith(
      res,
      expect.objectContaining({
        code: 500,
        error: TeamErrEnum.teamPluginInstallDisabled
      })
    );
  });

  it('returns 400 when multipart upload is missing files instead of falling back to 500', async () => {
    const instanceConfig = createDefaultInstanceConfig();
    instanceConfig.feature.enableTeamPluginUpload = true;
    global.systemInstanceConfig = instanceConfig;
    mocks.authUserPer.mockResolvedValueOnce({ teamId: 'team-1' });
    mocks.resolveMultipleFormData.mockRejectedValueOnce(new ApiHttpError(400, 'File not found'));

    const { req, res } = createNextHttpContext({
      method: 'POST',
      url: '/api/core/plugin/team/pkg/upload'
    });

    await handler(req, res);

    expect(mockJsonRes).toHaveBeenCalledWith(res, {
      code: 400,
      message: 'File not found'
    });
    expect(mocks.clearDiskTempFiles).toHaveBeenCalledWith([]);
  });
});
