import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNextHttpContext } from '@test/utils/httpFixture';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UserError } from '@fastgpt/global/common/error/utils';
import { useIPFrequencyLimit } from '@fastgpt/service/common/middle/reqFrequencyLimit';
import { jsonRes } from '@fastgpt/service/common/response';
import { getRedisRuntime, toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime';

const serviceEnv = vi.hoisted(() => ({ TRUSTED_PROXY_ENABLE: true, TRUSTED_PROXY_IPS: '' }));
vi.mock('@fastgpt/service/env', () => ({ serviceEnv }));

const middleware = useIPFrequencyLimit({ policy: 'wechat-login-qrcode' });
const getRedisConnection = () => getRedisRuntime().getCommandConnection();
const getCount = (ip: string) =>
  getRedisConnection().get(toPhysicalRedisKey(`rate-limit:ip:wechat-login-qrcode:ip:${ip}`));

const request = async ({
  headers,
  remoteAddress
}: {
  headers?: Record<string, string>;
  remoteAddress?: string;
}) => {
  const { req, res } = createNextHttpContext({ headers });
  Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
  await middleware(req, res);
  return res;
};

describe('useIPFrequencyLimit', () => {
  beforeEach(async () => {
    serviceEnv.TRUSTED_PROXY_ENABLE = true;
    vi.clearAllMocks();
    await getRedisConnection().flushdb();
  });

  it('always enforces IP limits for registered middleware', async () => {
    await request({ remoteAddress: '198.51.100.40' });
    await expect(getCount('198.51.100.40')).resolves.toBe('1');
  });

  it('ignores forwarding headers from untrusted direct clients', async () => {
    await request({
      remoteAddress: '198.51.100.20',
      headers: { 'x-forwarded-for': '203.0.113.50', 'x-real-ip': '203.0.113.51' }
    });

    await expect(getCount('198.51.100.20')).resolves.toBe('1');
    await expect(getCount('203.0.113.50')).resolves.toBeNull();
  });

  it('uses X-Forwarded-For when trusted proxy parsing is disabled', async () => {
    serviceEnv.TRUSTED_PROXY_ENABLE = false;
    await request({
      remoteAddress: '172.16.0.119',
      headers: { 'x-forwarded-for': '60.186.209.23', 'x-real-ip': '60.186.209.23' }
    });

    await expect(getCount('60.186.209.23')).resolves.toBe('1');
    await expect(getCount('172.16.0.119')).resolves.toBeNull();
  });

  it('uses the proxy-addr result for trusted proxy forwarding chains', async () => {
    await request({
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.50' }
    });

    await expect(getCount('203.0.113.50')).resolves.toBe('1');
    await expect(getCount('6.6.6.6')).resolves.toBeNull();
  });

  it('uses a shared key when client IP cannot be resolved', async () => {
    await request({ headers: { 'x-forwarded-for': '203.0.113.50' } });

    await expect(getCount('unknown')).resolves.toBe('1');
    await expect(getCount('203.0.113.50')).resolves.toBeNull();
  });

  it('uses the policy limits in the 429 response', async () => {
    const remoteAddress = '198.51.100.30';
    for (let count = 1; count <= 10; count++) {
      await request({ remoteAddress });
    }
    expect(jsonRes).not.toHaveBeenCalled();

    const blockedRes = await request({ remoteAddress });
    expect(jsonRes).toHaveBeenCalledTimes(1);
    expect(jsonRes).toHaveBeenCalledWith(
      blockedRes,
      expect.objectContaining({
        code: 429,
        error: expect.any(UserError)
      })
    );
    const [, jsonResProps] = vi.mocked(jsonRes).mock.calls[0];
    expect(jsonResProps?.error).toMatchObject({
      message: ERROR_ENUM.tooManyRequest,
      displayMessage: 'Too many request, request 10 times every 60 seconds'
    });
  });

  it('should allow requests when Redis is unavailable', async () => {
    const redis = getRedisConnection();
    vi.mocked(redis.multi).mockImplementationOnce(() => {
      throw new Error('Redis unavailable');
    });

    await request({ remoteAddress: '198.51.100.31' });

    expect(jsonRes).not.toHaveBeenCalled();
  });
});
