import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import {
  getMemberWriteFenceKey,
  getMemberWriteInflightKey,
  MemberWriteBarrier,
  MemberWriteBarrierDrainTimeoutError,
  MemberWriteBarrierFencedError,
  MemberWriteBarrierFenceUnavailableError
} from '@fastgpt/dal/redis/lease/memberWriteBarrier';
import { toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime/keyspace';

// 严格仅读取显式集成变量 REDIS_INTEGRATION_URL，与同目录其他 Redis 集成测试保持一致，杜绝误连开发库。
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('MemberWriteBarrier Redis integration', () => {
  const testRunId = `${process.pid}-${Date.now()}`;
  const teamId = '507f1f77bcf86cd7994390a1';
  const mkTmb = (suffix: string) => `tmb-${testRunId}-${suffix}`;
  const cleanupPhysicalKeys: string[] = [];
  const logger = { warn: vi.fn() };

  let client: Redis;
  let adapter: RedisCacheAdapter;
  let barrier: MemberWriteBarrier;

  const trackTarget = (target: { teamId: string; tmbId: string }) => {
    cleanupPhysicalKeys.push(
      toPhysicalRedisKey(getMemberWriteFenceKey(target)),
      toPhysicalRedisKey(getMemberWriteInflightKey(target))
    );
    return target;
  };

  beforeAll(async () => {
    client = new Redis(redisUrl!, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await client.connect();
    adapter = new RedisCacheAdapter({ getCommandClient: () => client });
    barrier = new MemberWriteBarrier({ redis: adapter, logger });
  });

  beforeEach(() => {
    logger.warn.mockClear();
  });

  afterAll(async () => {
    if (!client) return;
    // 按单 key 清理，避免多成员 key 在 Redis Cluster 模式下跨槽触发 CROSSSLOT。
    await Promise.all(cleanupPhysicalKeys.map((key) => client.del(key)));
    await client.quit();
  });

  it('allows 10 concurrent write slots for the same active member with zero serialization', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('concurrent-10') });
    const allEntered = Promise.withResolvers<void>();
    const releaseAll = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;

    const tasks = Array.from({ length: 10 }, (_, idx) =>
      barrier.withWriteSlot({
        ...target,
        ttlMs: 5_000,
        fn: async ({ assertValid }) => {
          active += 1;
          peak = Math.max(peak, active);
          if (active === 10) {
            allEntered.resolve();
          }
          await releaseAll.promise;
          assertValid();
          active -= 1;
          return idx;
        }
      })
    );

    await allEntered.promise;
    expect(peak).toBe(10);
    expect(await client.zcard(toPhysicalRedisKey(getMemberWriteInflightKey(target)))).toBe(10);

    releaseAll.resolve();
    const results = await Promise.all(tasks);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await client.exists(toPhysicalRedisKey(getMemberWriteInflightKey(target)))).toBe(0);
  });

  it('keeps different members in the same team completely isolated during leave fence', async () => {
    const leavingTarget = trackTarget({ teamId, tmbId: mkTmb('leaving-a') });
    const activeTarget = trackTarget({ teamId, tmbId: mkTmb('active-b') });

    const fenceEntered = Promise.withResolvers<void>();
    const releaseFence = Promise.withResolvers<void>();

    const leavePromise = barrier.withLeaveFence({
      ...leavingTarget,
      ttlMs: 5_000,
      fn: async () => {
        fenceEntered.resolve();
        await releaseFence.promise;
        return 'left';
      }
    });

    await fenceEntered.promise;

    await expect(
      barrier.withWriteSlot({ ...leavingTarget, fn: async () => 'blocked' })
    ).rejects.toBeInstanceOf(MemberWriteBarrierFencedError);

    const bResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        barrier.withWriteSlot({ ...activeTarget, fn: async () => `b-${idx}` })
      )
    );
    expect(bResults).toEqual(['b-0', 'b-1', 'b-2', 'b-3', 'b-4']);

    releaseFence.resolve();
    await expect(leavePromise).resolves.toBe('left');
    expect(await client.exists(toPhysicalRedisKey(getMemberWriteFenceKey(leavingTarget)))).toBe(0);
  });

  it('immediately fences new writes while waiting for prior in-flight writes to drain', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('drain-order') });
    const inFlightEntered = Promise.withResolvers<void>();
    const releaseInFlight = Promise.withResolvers<void>();
    const events: string[] = [];

    const writePromise = barrier.withWriteSlot({
      teamId: target.teamId.toUpperCase(),
      tmbId: target.tmbId,
      ttlMs: 5_000,
      fn: async ({ assertValid }) => {
        events.push('write-entered');
        inFlightEntered.resolve();
        await releaseInFlight.promise;
        assertValid();
        events.push('write-committed');
        return 'created';
      }
    });

    await inFlightEntered.promise;

    const leavePromise = barrier.withLeaveFence({
      ...target,
      ttlMs: 5_000,
      drainTimeoutMs: 3_000,
      pollIntervalMs: 15,
      fn: async ({ assertValid }) => {
        assertValid();
        events.push('leave-entered');
        return 'transferred';
      }
    });

    await vi.waitFor(async () => {
      expect(await client.exists(toPhysicalRedisKey(getMemberWriteFenceKey(target)))).toBe(1);
    });
    expect(events).toEqual(['write-entered']);

    await expect(
      barrier.withWriteSlot({ ...target, fn: async () => 'late-write' })
    ).rejects.toBeInstanceOf(MemberWriteBarrierFencedError);

    releaseInFlight.resolve();
    await expect(writePromise).resolves.toBe('created');
    await expect(leavePromise).resolves.toBe('transferred');
    expect(events).toEqual(['write-entered', 'write-committed', 'leave-entered']);
    expect(await client.exists(toPhysicalRedisKey(getMemberWriteFenceKey(target)))).toBe(0);
    expect(await client.exists(toPhysicalRedisKey(getMemberWriteInflightKey(target)))).toBe(0);
  });

  it('prunes expired stale tokens using Redis server TIME so leave fence never hangs forever', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('stale-token') });
    const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(target));

    await client.zadd(inflightPhysical, 1_000, 'crashed-process-token');
    expect(await client.zcard(inflightPhysical)).toBe(1);

    await expect(
      barrier.withLeaveFence({
        ...target,
        ttlMs: 5_000,
        drainTimeoutMs: 500,
        fn: async () => 'drained-stale'
      })
    ).resolves.toBe('drained-stale');

    expect(await client.exists(inflightPhysical)).toBe(0);
  });

  it('times out draining long-running writes and releases fence cleanly', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('drain-timeout') });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const longWrite = barrier.withWriteSlot({
      ...target,
      ttlMs: 5_000,
      fn: async () => {
        entered.resolve();
        await release.promise;
      }
    });
    await entered.promise;

    await expect(
      barrier.withLeaveFence({
        ...target,
        ttlMs: 5_000,
        drainTimeoutMs: 120,
        pollIntervalMs: 20,
        fn: async () => 'should-not-run'
      })
    ).rejects.toBeInstanceOf(MemberWriteBarrierDrainTimeoutError);

    expect(await client.exists(toPhysicalRedisKey(getMemberWriteFenceKey(target)))).toBe(0);
    await expect(
      barrier.withWriteSlot({ ...target, fn: async () => 'after-timeout-ok' })
    ).resolves.toBe('after-timeout-ok');

    release.resolve();
    await longWrite;
  });

  it('handles concurrent leave fence contention and never deletes another holder fence on release', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('fence-contention') });
    const fencePhysical = toPhysicalRedisKey(getMemberWriteFenceKey(target));
    const entered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const contentionCalls: number[] = [];

    const first = barrier.withLeaveFence({
      ...target,
      ttlMs: 5_000,
      fn: async () => {
        entered.resolve();
        await releaseFirst.promise;
        return 'first-done';
      }
    });
    await entered.promise;

    await expect(
      barrier.withLeaveFence({
        ...target,
        ttlMs: 5_000,
        waitFenceTimeoutMs: 0,
        onFenceContention: async () => {
          contentionCalls.push(1);
        },
        fn: async () => 'never'
      })
    ).rejects.toBeInstanceOf(MemberWriteBarrierFenceUnavailableError);
    expect(contentionCalls).toHaveLength(1);

    const second = barrier.withLeaveFence({
      ...target,
      ttlMs: 5_000,
      waitFenceTimeoutMs: 3_000,
      pollIntervalMs: 15,
      fn: async () => 'second-done'
    });
    releaseFirst.resolve();
    await expect(first).resolves.toBe('first-done');
    await expect(second).resolves.toBe('second-done');

    // 验证提交前失租触发 assertValid 抛 RedisLeaseLostError，且退出 finally 时绝不误删新持有者的 fenceToken。
    const lostEntered = Promise.withResolvers<void>();
    const releaseLost = Promise.withResolvers<void>();
    const oldHolder = barrier.withLeaveFence({
      ...target,
      ttlMs: 300,
      renewIntervalMs: 40,
      fn: async ({ signal, assertValid }) => {
        lostEntered.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await releaseLost.promise;
        assertValid();
      }
    });
    await lostEntered.promise;
    await client.set(fencePhysical, 'replacement-fence-token', 'PX', 5_000);
    releaseLost.resolve();
    await expect(oldHolder).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(await client.get(fencePhysical)).toBe('replacement-fence-token');
  });

  it('renews write slot via heartbeat, aborts on pre-commit loss, and preserves committed result on post-commit loss', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('heartbeat-renew') });
    const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(target));

    // 1. 心跳续租维持超过单次 TTL 的执行。
    await expect(
      barrier.withWriteSlot({
        ...target,
        ttlMs: 240,
        renewIntervalMs: 50,
        fn: async ({ assertValid }) => {
          await new Promise((resolve) => setTimeout(resolve, 320));
          assertValid();
          return 'renewed-ok';
        }
      })
    ).resolves.toBe('renewed-ok');

    // 2. token 被外部删除后，提交前调用 assertValid 必抛 RedisLeaseLostError。
    let abortedReason: unknown;
    await expect(
      barrier.withWriteSlot({
        ...target,
        ttlMs: 400,
        renewIntervalMs: 40,
        fn: async ({ signal, assertValid }) => {
          await client.del(inflightPhysical);
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener(
              'abort',
              () => {
                abortedReason = signal.reason;
                resolve();
              },
              { once: true }
            );
          });
          assertValid();
          return 'should-fail';
        }
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(abortedReason).toBeInstanceOf(RedisLeaseLostError);

    // 3. 若事务已完成提交后才检测到失租，则保留返回值并记录 warn（严禁伪造回滚异常）。
    logger.warn.mockClear();
    await expect(
      barrier.withWriteSlot({
        ...target,
        ttlMs: 400,
        renewIntervalMs: 40,
        fn: async ({ signal }) => {
          await client.del(inflightPhysical);
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'committed-result';
        }
      })
    ).resolves.toBe('committed-result');
    expect(logger.warn).toHaveBeenCalledWith(
      'Member write barrier lease lost after callback completed; preserving committed result',
      expect.objectContaining({ key: getMemberWriteInflightKey(target) })
    );
  });

  it('detects deleted inflight and fence keys immediately via verifyValid well before heartbeat interval', async () => {
    // 1. 写入刚进入槽位（远早于 5s 心跳），删除 inflight 键 → 离职侧立即排空进入 → 原写入 verifyValid 立即报 RedisLeaseLostError。
    const writeTarget = trackTarget({ teamId, tmbId: mkTmb('live-verify-write') });
    const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(writeTarget));
    const writeEntered = Promise.withResolvers<void>();
    const allowWriteVerify = Promise.withResolvers<void>();
    let writeSignal: AbortSignal | undefined;

    const writePromise = barrier.withWriteSlot({
      ...writeTarget,
      ttlMs: 30_000,
      renewIntervalMs: 5_000,
      fn: async ({ signal, verifyValid }) => {
        writeSignal = signal;
        writeEntered.resolve();
        await allowWriteVerify.promise;
        await verifyValid();
        return 'should-not-commit';
      }
    });
    const writeRejection = writePromise.catch((error) => error);
    await writeEntered.promise;

    await client.del(inflightPhysical);
    // 离职侧此时应立即排空完成并进入临界区。
    await expect(
      barrier.withLeaveFence({
        ...writeTarget,
        ttlMs: 5_000,
        drainTimeoutMs: 500,
        fn: async ({ verifyValid }) => {
          await verifyValid();
          return 'drained-immediately';
        }
      })
    ).resolves.toBe('drained-immediately');

    allowWriteVerify.resolve();
    expect(await writeRejection).toBeInstanceOf(RedisLeaseLostError);
    expect(writeSignal?.aborted).toBe(true);

    // 2. 离职刚拿到 fence（远早于 5s 心跳），删除 fence 键 → 新写入立即进入 → 原离职 verifyValid 立即报 RedisLeaseLostError。
    const fenceTarget = trackTarget({ teamId, tmbId: mkTmb('live-verify-fence') });
    const fencePhysical = toPhysicalRedisKey(getMemberWriteFenceKey(fenceTarget));
    const fenceEntered = Promise.withResolvers<void>();
    const allowFenceVerify = Promise.withResolvers<void>();
    let fenceSignal: AbortSignal | undefined;

    const leavePromise = barrier.withLeaveFence({
      ...fenceTarget,
      ttlMs: 30_000,
      renewIntervalMs: 5_000,
      fn: async ({ signal, verifyValid }) => {
        fenceSignal = signal;
        fenceEntered.resolve();
        await allowFenceVerify.promise;
        await verifyValid();
        return 'should-not-commit-leave';
      }
    });
    const leaveRejection = leavePromise.catch((error) => error);
    await fenceEntered.promise;

    await client.del(fencePhysical);
    await expect(
      barrier.withWriteSlot({
        ...fenceTarget,
        ttlMs: 5_000,
        fn: async ({ verifyValid }) => {
          await verifyValid();
          return 'new-write-entered';
        }
      })
    ).resolves.toBe('new-write-entered');

    allowFenceVerify.resolve();
    expect(await leaveRejection).toBeInstanceOf(RedisLeaseLostError);
    expect(fenceSignal?.aborted).toBe(true);
  });
});
