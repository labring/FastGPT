import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRedisRuntime, toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { RATE_LIMIT_KEY_PREFIX } from '@fastgpt/service/common/rateLimit/core';
import { assertFileUrlInferRateLimit } from '@fastgpt/service/common/rateLimit/interface/file';

const getRedisConnection = () => getRedisRuntime().getCommandConnection();

describe('assertFileUrlInferRateLimit', () => {
  beforeEach(async () => {
    await getRedisConnection().flushdb();
  });

  it('登录用户每分钟最多允许 10 次探测，不同用户配额独立', async () => {
    const userA = { type: 'user', userId: 'user-a' } as const;
    const userB = { type: 'user', userId: 'user-b' } as const;

    for (let i = 0; i < 10; i++) {
      await expect(assertFileUrlInferRateLimit(userA)).resolves.toBeUndefined();
    }
    await expect(assertFileUrlInferRateLimit(userA)).rejects.toBe(ERROR_ENUM.tooManyRequest);
    await expect(assertFileUrlInferRateLimit(userB)).resolves.toBeUndefined();

    const keyA = toPhysicalRedisKey(`${RATE_LIMIT_KEY_PREFIX}:file:infer-url:user:user-a`);
    await expect(getRedisConnection().get(keyA)).resolves.toBe('11');
  });

  it('匿名外链按 outLinkId 与 IP 组合执行 1 分钟 10 次限流', async () => {
    const visitor1 = { type: 'outLink', outLinkId: 'link-1', ip: '198.51.100.1' } as const;
    const visitor2 = { type: 'outLink', outLinkId: 'link-1', ip: '198.51.100.2' } as const;

    for (let i = 0; i < 10; i++) {
      await expect(assertFileUrlInferRateLimit(visitor1)).resolves.toBeUndefined();
    }
    await expect(assertFileUrlInferRateLimit(visitor1)).rejects.toBe(ERROR_ENUM.tooManyRequest);
    await expect(assertFileUrlInferRateLimit(visitor2)).resolves.toBeUndefined();
  });

  it('Redis 不可用时按 fail-closed 策略拒绝探测', async () => {
    vi.mocked(getRedisConnection().multi).mockImplementationOnce(() => {
      throw new Error('Redis unavailable');
    });

    await expect(
      assertFileUrlInferRateLimit({ type: 'user', userId: 'user-redis-down' })
    ).rejects.toBe(ERROR_ENUM.tooManyRequest);
  });
});
