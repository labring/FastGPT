import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LicensePayloadSchema, type LicenseDataType } from '@fastgpt/global/common/system/types';

const mocks = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.GET,
  POST: mocks.POST,
  PUT: mocks.PUT,
  DELETE: mocks.DELETE
}));

import { getLicenseData } from '@/web/admin/license/api';

describe('admin license api boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes HTTP 200 null response (inactive license) to undefined', async () => {
    mocks.GET.mockResolvedValueOnce(null);

    const res = await getLicenseData();

    expect(res).toBeUndefined();
    expect(mocks.GET).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/proApi/admin/license/auth' })
    );
  });

  it('propagates a missing Pro endpoint instead of reporting an inactive license', async () => {
    const error = { status: 404 };
    mocks.GET.mockRejectedValueOnce(error);
    await expect(getLicenseData()).rejects.toBe(error);
  });

  it('distinguishes a missing response payload from explicit null', async () => {
    mocks.GET.mockResolvedValueOnce(undefined);
    await expect(getLicenseData()).rejects.toThrow();
  });

  it('passes through active license payload unchanged', async () => {
    const activeLicense: LicenseDataType = LicensePayloadSchema.parse({
      company: 'FastGPT Test',
      startTime: '2026-01-01T00:00:00.000Z',
      expiredTime: '2027-01-01T00:00:00.000Z',
      limits: {
        maxUsers: 100,
        maxApps: 50,
        maxDatasets: 20
      },
      functions: {
        sso: true,
        pay: false,
        eval: false,
        datasetEnhance: false,
        assistantGenerate: false,
        portal: false,
        sandboxSkills: false
      }
    });
    mocks.GET.mockResolvedValueOnce(activeLicense);

    const res = await getLicenseData();

    expect(res).toEqual(activeLicense);
  });
});
