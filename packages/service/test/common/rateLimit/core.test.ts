import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getRedisRuntime, toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime';
import {
  RATE_LIMIT_KEY_PREFIX,
  defineRateLimitInterface
} from '@fastgpt/service/common/rateLimit/core';
import { checkIPRateLimit } from '@fastgpt/service/common/rateLimit/interface/ip';
import { RateLimitSceneEnum } from '@fastgpt/service/common/rateLimit/type';

const getRedisConnection = () => getRedisRuntime().getCommandConnection();

describe('rateLimit core', () => {
  beforeEach(async () => {
    await getRedisConnection().flushdb();
  });

  it.each([
    ['wechat-login-qrcode', 10],
    ['puzzle-create', 30],
    ['puzzle-verify', 60],
    ['session-refresh', 120],
    ['oauth-device-code', 30],
    ['oauth-authorize-query', 60],
    ['oauth-authorize-approve', 60],
    ['oauth-device-query', 60],
    ['oauth-device-approve', 60],
    ['oauth-token', 120]
  ] as const)('沿用 %s 的 IP 键和每分钟 %i 次额度', async (policy, limit) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const params = { policy, ip: '192.0.2.1' };
    const key = toPhysicalRedisKey(`rate-limit:ip:${policy}:ip:${params.ip}`);

    for (let count = 1; count <= limit; count++) {
      await expect(checkIPRateLimit(params)).resolves.toBe(true);
    }
    await expect(checkIPRateLimit(params)).resolves.toBe(false);
    await expect(getRedisConnection().get(key)).resolves.toBe(String(limit + 1));
    await expect(getRedisConnection().ttl(key)).resolves.toBe(60);
    await expect(checkIPRateLimit({ ...params, ip: '192.0.2.2' })).resolves.toBe(true);
  });

  it('对动态 key segment 进行编码', async () => {
    await checkIPRateLimit({ policy: 'puzzle-create', ip: '2001:db8::1' });

    const key = toPhysicalRedisKey(
      `${RATE_LIMIT_KEY_PREFIX}:ip:puzzle-create:ip:2001%3Adb8%3A%3A1`
    );
    await expect(getRedisConnection().get(key)).resolves.toBe('1');
  });

  it('支持按增量原子消费额度', async () => {
    const rateLimit = defineRateLimitInterface<{ increment: number }>({
      scene: RateLimitSceneEnum.Upload,
      policy: 'increment-test',
      failureMode: 'closed',
      getKeySegments: () => ['identity', 'member-1'],
      getLimit: () => 3,
      getWindowSeconds: () => 60,
      getIncrement: ({ increment }) => increment,
      createError: () => new Error('rate limited')
    });

    await expect(rateLimit.assert({ increment: 2 })).resolves.toBeUndefined();
    await expect(rateLimit.assert({ increment: 2 })).rejects.toBeTruthy();
  });

  it('fail-open 接口在 Redis 故障时放行', async () => {
    vi.mocked(getRedisConnection().multi).mockImplementationOnce(() => {
      throw new Error('Redis unavailable');
    });

    await expect(checkIPRateLimit({ policy: 'session-refresh', ip: '192.0.2.3' })).resolves.toBe(
      true
    );
  });

  it('fail-closed 接口在 Redis 故障时拒绝', async () => {
    const rateLimit = defineRateLimitInterface<{ account: string }>({
      scene: RateLimitSceneEnum.AccountVerification,
      policy: 'fail-closed-test',
      failureMode: 'closed',
      getKeySegments: ({ account }) => ['account', account],
      getLimit: () => 1,
      getWindowSeconds: () => 60,
      createError: () => new Error('rate limited')
    });
    vi.mocked(getRedisConnection().multi).mockImplementationOnce(() => {
      throw new Error('Redis unavailable');
    });

    await expect(rateLimit.check({ account: 'test@example.com' })).resolves.toBe(false);
  });

  it('非法额度配置不会被故障策略隐藏', async () => {
    const rateLimit = defineRateLimitInterface<string>({
      scene: RateLimitSceneEnum.Ip,
      policy: 'invalid-limit',
      failureMode: 'open',
      getKeySegments: (ip) => ['ip', ip],
      getLimit: () => 0,
      getWindowSeconds: () => 60,
      createError: () => new Error('rate limited')
    });

    await expect(rateLimit.check('192.0.2.4')).rejects.toMatchObject({
      code: 'REDIS_INVALID_ARGUMENT',
      operation: 'rateLimit.consume'
    });
  });
});
