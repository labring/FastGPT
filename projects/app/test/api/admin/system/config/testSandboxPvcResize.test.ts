import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import type { TestSandboxPvcResizeResponse } from '@fastgpt/global/openapi/admin/system/instanceConfig/testSandboxPvcResize';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  refreshSystemInstanceConfig: vi.fn(),
  testSandboxPvcResize: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));
vi.mock('@fastgpt/service/common/system/systemInstanceConfig/service', () => ({
  systemInstanceConfig: { refresh: mocks.refreshSystemInstanceConfig }
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/pvcResize/probe', () => ({
  testSandboxPvcResize: mocks.testSandboxPvcResize
}));

import handler from '@/pages/api/admin/system/config/testSandboxPvcResize';

describe('POST /api/admin/system/config/testSandboxPvcResize', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue({ userId: 'root' });
    mocks.refreshSystemInstanceConfig.mockResolvedValue({});
  });

  it('requires system administrator authorization before refreshing or probing', async () => {
    mocks.authSystemAdmin.mockRejectedValueOnce(new Error('denied'));
    const res = await Call<unknown, unknown, TestSandboxPvcResizeResponse>(handler, {});
    expect(res.code).not.toBe(200);
    expect(mocks.refreshSystemInstanceConfig).not.toHaveBeenCalled();
    expect(mocks.testSandboxPvcResize).not.toHaveBeenCalled();
  });

  it('refreshes the local snapshot before running the probe and parses success/failure results', async () => {
    const okPayload = {
      supported: true,
      responseTimeMs: 4200,
      initialBytes: 1_038_090_240,
      resizedBytes: 2_095_054_848
    };
    mocks.testSandboxPvcResize.mockResolvedValueOnce(okPayload);

    const okRes = await Call<unknown, unknown, TestSandboxPvcResizeResponse>(handler, {});
    expect(okRes.code).toBe(200);
    expect(okRes.data).toEqual(okPayload);
    expect(mocks.refreshSystemInstanceConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.testSandboxPvcResize.mock.invocationCallOrder[0]
    );

    const failPayload = {
      supported: false,
      responseTimeMs: 1800,
      error: 'StorageClass does not allow volume expansion'
    };
    mocks.testSandboxPvcResize.mockResolvedValueOnce(failPayload);

    const failRes = await Call<unknown, unknown, TestSandboxPvcResizeResponse>(handler, {});
    expect(failRes.code).toBe(200);
    expect(failRes.data).toEqual(failPayload);
  });
});
