import { setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkRedisHealth: vi.fn(),
  loadModelProviders: vi.fn(),
  runCode: vi.fn(),
  isCodeSandboxConfigured: vi.fn(),
  postHealth: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => ({
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError
  })
}));

vi.mock('@fastgpt/dal/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/redis')>()),
  checkRedisHealth: mocks.checkRedisHealth
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/model', () => ({
  loadModelProviders: mocks.loadModelProviders
}));
vi.mock('@fastgpt/service/thirdProvider/codeSandbox', () => ({
  codeSandbox: { runCode: mocks.runCode },
  isCodeSandboxConfigured: mocks.isCodeSandboxConfigured
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', () => ({
  postHealth: mocks.postHealth
}));

import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { InitialErrorEnum } from '@fastgpt/service/common/system/constants';
import { instrumentationCheck } from '@/service/common/system/health';

describe('instrumentationCheck', () => {
  const publicBucketHealth = vi.fn();
  const privateBucketHealth = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRedisHealth.mockResolvedValue(undefined);
    mocks.loadModelProviders.mockResolvedValue(undefined);
    mocks.runCode.mockResolvedValue(undefined);
    mocks.isCodeSandboxConfigured.mockReturnValue(true);
    mocks.postHealth.mockResolvedValue({ auth: true, data: '' });
    publicBucketHealth.mockResolvedValue(undefined);
    privateBucketHealth.mockResolvedValue(undefined);
    global.s3BucketMap = {
      [S3Buckets.public]: { checkBucketHealth: publicBucketHealth },
      [S3Buckets.private]: { checkBucketHealth: privateBucketHealth }
    } as any;
    setTestLicenseActive(false);
  });

  it('checks Redis before the remaining production dependencies', async () => {
    await expect(instrumentationCheck()).resolves.toBeUndefined();

    expect(mocks.checkRedisHealth).toHaveBeenCalledTimes(1);
    expect(publicBucketHealth).toHaveBeenCalledTimes(1);
    expect(privateBucketHealth).toHaveBeenCalledTimes(1);
    expect(mocks.loadModelProviders).toHaveBeenCalledTimes(1);
    expect(mocks.runCode).toHaveBeenCalledTimes(1);
  });

  it('fails startup when Redis health check fails', async () => {
    mocks.checkRedisHealth.mockRejectedValueOnce(new Error('redis unavailable'));

    await expect(instrumentationCheck()).rejects.toContain(
      `[${InitialErrorEnum.REDIS_ERROR}] Redis: redis unavailable`
    );
    expect(publicBucketHealth).not.toHaveBeenCalled();
  });

  it('reports public and private bucket health failures separately', async () => {
    publicBucketHealth.mockRejectedValueOnce(new Error('public unavailable'));
    await expect(instrumentationCheck()).rejects.toContain(
      `[${InitialErrorEnum.S3_ERROR}] public bucket: public unavailable`
    );

    publicBucketHealth.mockResolvedValueOnce(undefined);
    privateBucketHealth.mockRejectedValueOnce(new Error('private unavailable'));
    await expect(instrumentationCheck()).rejects.toContain(
      `[${InitialErrorEnum.S3_ERROR}] private bucket: private unavailable`
    );
  });

  it('fails startup when model providers cannot be loaded', async () => {
    mocks.loadModelProviders.mockRejectedValueOnce(new Error('plugin unavailable'));

    await expect(instrumentationCheck()).rejects.toContain(
      `[${InitialErrorEnum.PLUGIN_ERROR}]: plugin unavailable`
    );
    expect(mocks.runCode).not.toHaveBeenCalled();
  });

  it('validates the Pro service only for Plus deployments', async () => {
    setTestLicenseActive(true);
    mocks.postHealth.mockResolvedValueOnce({ auth: false, data: '' });

    await expect(instrumentationCheck()).rejects.toContain(`[${InitialErrorEnum.PRO_ERROR}]`);
    expect(mocks.postHealth).toHaveBeenCalledTimes(1);
  });

  it('logs only sanitized text when Pro health check fails with an Axios-like error', async () => {
    setTestLicenseActive(true);
    const secretToken = 'pro-secret-token-value';
    const axiosLikeError = Object.assign(new Error('connect ECONNREFUSED'), {
      config: { headers: { rootkey: secretToken } }
    });
    mocks.postHealth.mockRejectedValueOnce(axiosLikeError);

    await expect(instrumentationCheck()).rejects.toContain(`[${InitialErrorEnum.PRO_ERROR}]`);
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      `[${InitialErrorEnum.PRO_ERROR}]: connect ECONNREFUSED`
    );
    const loggedJson = JSON.stringify(mocks.loggerError.mock.calls);
    expect(loggedJson).not.toContain(secretToken);
    expect(loggedJson).not.toContain('rootkey');
  });

  it('treats the sandbox health check as degraded instead of blocking startup', async () => {
    mocks.runCode.mockRejectedValueOnce(new Error('sandbox unavailable'));

    await expect(instrumentationCheck()).resolves.toBeUndefined();
  });

  it('skips the sandbox check when it is not configured', async () => {
    mocks.isCodeSandboxConfigured.mockReturnValue(false);
    await expect(instrumentationCheck()).resolves.toBeUndefined();
    expect(mocks.runCode).not.toHaveBeenCalled();
  });
});
