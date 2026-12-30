import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import Redis from 'ioredis';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';
import type { VerificationCodeType } from '@fastgpt/global/support/user/account/verification/type';
import {
  closeRedisRuntime,
  configureRedisRuntime,
  getRedisRuntime
} from '@fastgpt/dal/redis/runtime/connection';
import { verificationSendCooldown } from '@fastgpt/dal/redis/caches/verificationSendCooldown';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisUrl = process.env.REDIS_INTEGRATION_URL;

const createRequest = (type: VerificationCodeType) => ({
  type,
  account: `${randomUUID()}@example.com`,
  ownerToken: randomUUID(),
  ttlMs: 60_000
});

const expectImmediateRetry = async (request: ReturnType<typeof createRequest>) => {
  const retry = { ...request, ownerToken: randomUUID() };
  expect(await verificationSendCooldown.acquire(retry)).toBe(true);
  expect(await verificationSendCooldown.release(retry)).toBe(true);
};

describe.runIf(redisUrl)('verification send cooldown on Redis', () => {
  beforeEach(() => {
    if (!redisUrl) throw new Error('Missing Redis integration URL');
    configureRedisRuntime({
      redisUrl,
      // 让真实连接在 DAL 的 3 秒操作超时之后、ioredis 的 5 秒命令超时之前恢复。
      clientFactory: (options) => new Redis({ ...options, retryStrategy: () => 3500 })
    });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await closeRedisRuntime();
  });

  it('admits a single owner per recipient and template and only releases that owner', async () => {
    const account = `test:+{*}:${randomUUID()}@example.com`;
    const attempts = Array.from({ length: 32 }, () => ({
      type: VerificationCodeTypeEnum.login as const,
      account,
      ownerToken: randomUUID(),
      ttlMs: 60_000
    }));
    const acquired = await Promise.all(attempts.map(verificationSendCooldown.acquire));
    expect(acquired.filter(Boolean)).toHaveLength(1);
    const owner = attempts[acquired.indexOf(true)];
    const other = attempts[acquired.indexOf(false)];
    const anotherType = { ...other, type: VerificationCodeTypeEnum.bindNotification } as const;
    const anotherAccount = { ...other, account: `other-${account}` };

    expect(await verificationSendCooldown.acquire(anotherType)).toBe(true);
    expect(await verificationSendCooldown.acquire(anotherAccount)).toBe(true);
    expect(await verificationSendCooldown.release(other)).toBe(false);
    expect(await verificationSendCooldown.acquire(other)).toBe(false);
    expect(await verificationSendCooldown.release(owner)).toBe(true);
    expect(await verificationSendCooldown.acquire(other)).toBe(true);
    for (const current of [other, anotherType, anotherAccount]) {
      expect(await verificationSendCooldown.release(current)).toBe(true);
    }
  });

  it.each(['disconnecting', 'reconnecting'])(
    'allows immediate retry after Redis was %s',
    async (phase) => {
      const client = getRedisRuntime().getCommandConnection();
      await client.ping();
      const request = createRequest(VerificationCodeTypeEnum.bindNotification);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const reconnecting = once(client, 'reconnecting');
      client.disconnect(true);
      // socket 已关闭但客户端尚未收到 close 事件时，status 仍可能是 ready。
      if (phase === 'reconnecting') await reconnecting;
      const failed = expect(verificationSendCooldown.acquire(request)).rejects.toMatchObject({
        operation: 'lease.acquire'
      });
      await reconnecting;
      await vi.advanceTimersByTimeAsync(3000);
      await failed;
      const ready = once(client, 'ready');
      await vi.advanceTimersByTimeAsync(500);
      await ready;
      vi.useRealTimers();

      await expectImmediateRetry(request);
    }
  );

  it('allows immediate retry when a writable connection stalls past the deadline', async () => {
    const client = getRedisRuntime().getCommandConnection();
    await client.ping();
    const request = createRequest(VerificationCodeTypeEnum.bindNotification);

    // 模拟半开连接：客户端仍为 ready，socket 接受写入，但网络恢复后才发出缓冲的命令。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    client.stream.cork();
    try {
      const failed = expect(verificationSendCooldown.acquire(request)).rejects.toMatchObject({
        code: 'REDIS_OPERATION_TIMEOUT'
      });
      await vi.advanceTimersByTimeAsync(3000);
      await failed;
    } finally {
      client.stream.uncork();
      vi.useRealTimers();
    }

    await client.ping();
    await expectImmediateRetry(request);
  });

  it('does not acquire a cooldown after the initial connection missed the deadline', async () => {
    const client = getRedisRuntime().getCommandConnection();
    const ready = once(client, 'ready');
    const request = createRequest(VerificationCodeTypeEnum.login);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(verificationSendCooldown.acquire(request)).rejects.toMatchObject({
      code: 'REDIS_OPERATION_TIMEOUT'
    });
    // 在首次网络 I/O 回调前推进操作超时，随后让真实连接完成握手。
    vi.advanceTimersByTime(3000);
    await failed;
    vi.useRealTimers();
    await ready;
    await client.ping();
    await expectImmediateRetry(request);
  });

  it('expires without renewal and rejects a stale release after takeover', async () => {
    const old = {
      type: VerificationCodeTypeEnum.login as const,
      account: `${randomUUID()}@example.com`,
      ownerToken: randomUUID(),
      ttlMs: 150
    };
    const next = { ...old, ownerToken: randomUUID(), ttlMs: 60_000 };
    expect(await verificationSendCooldown.acquire(old)).toBe(true);
    await vi.waitFor(
      async () => {
        expect(await verificationSendCooldown.acquire(next)).toBe(true);
      },
      { timeout: 3000 }
    );
    expect(await verificationSendCooldown.release(old)).toBe(false);
    expect(await verificationSendCooldown.acquire(old)).toBe(false);
    expect(await verificationSendCooldown.release(next)).toBe(true);
  });
});
