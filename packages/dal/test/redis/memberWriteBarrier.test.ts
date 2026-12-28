import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { RedisLeaseAcquireError, RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import {
  getMemberWriteFenceKey,
  getMemberWriteInflightKey,
  MemberWriteBarrier,
  MemberWriteBarrierDrainTimeoutError,
  MemberWriteBarrierFencedError,
  MemberWriteBarrierFenceUnavailableError
} from '@fastgpt/dal/redis/lease/memberWriteBarrier';
import {
  RedisInvalidArgumentError,
  RedisInvalidResponseError
} from '@fastgpt/dal/redis/runtime/errors';
import { toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime/keyspace';
import { evalMemberWriteBarrierScriptInMemory } from './memberWriteBarrierMockHelper';

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createInMemoryAdapter = () => {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const expiryMap = new Map<string, number>();

  const isExpired = (key: string) => {
    const exp = expiryMap.get(key);
    if (exp !== undefined && exp <= Date.now()) {
      strings.delete(key);
      zsets.delete(key);
      expiryMap.delete(key);
      return true;
    }
    return false;
  };

  const pruneZSet = (zset: Map<string, number>, now: number) => {
    for (const [member, score] of zset.entries()) {
      if (score <= now) zset.delete(member);
    }
  };

  const evalScript = vi.fn(
    async ({
      script,
      keys,
      args = []
    }: {
      script: string;
      keys: readonly string[];
      args?: readonly (string | number)[];
    }) => {
      const physicalKeys = keys.map((key) => toPhysicalRedisKey(key));
      const res = evalMemberWriteBarrierScriptInMemory({
        script,
        keys: physicalKeys,
        argv: args,
        getString: (targetKey) => (isExpired(targetKey) ? null : (strings.get(targetKey) ?? null)),
        setStringWithPx: (targetKey, value, ttlMs) => {
          strings.set(targetKey, value);
          expiryMap.set(targetKey, Date.now() + ttlMs);
        },
        deleteString: (targetKey) => {
          if (!strings.has(targetKey)) return 0;
          strings.delete(targetKey);
          expiryMap.delete(targetKey);
          return 1;
        },
        getZSet: (targetKey) => {
          if (isExpired(targetKey)) zsets.delete(targetKey);
          let zset = zsets.get(targetKey);
          if (!zset) {
            zset = new Map<string, number>();
            zsets.set(targetKey, zset);
          }
          return zset;
        },
        getExistingZSet: (targetKey) => (isExpired(targetKey) ? undefined : zsets.get(targetKey)),
        deleteZSet: (targetKey) => {
          zsets.delete(targetKey);
          expiryMap.delete(targetKey);
        },
        pruneZSet,
        setExpiryAtMs: (targetKey, expireAtMs) => {
          expiryMap.set(targetKey, expireAtMs);
        }
      });
      if (!res.handled) {
        throw new Error('Unhandled script in mock');
      }
      return res.result;
    }
  );

  return { evalScript, strings, zsets, expiryMap };
};

describe('MemberWriteBarrier unit behavior', () => {
  const logger = { warn: vi.fn() };

  beforeEach(() => {
    vi.useRealTimers();
    logger.warn.mockClear();
  });

  it('normalizes uppercase entity IDs and validates keys and heartbeat options', async () => {
    const upperTeam = '507F1F77BCF86CD799439011';
    const upperTmb = '507F1F77BCF86CD799439012';
    expect(getMemberWriteFenceKey({ teamId: upperTeam, tmbId: upperTmb })).toBe(
      `member-write-fence:${upperTeam.toLowerCase()}:${upperTmb.toLowerCase()}`
    );
    expect(getMemberWriteInflightKey({ teamId: upperTeam, tmbId: upperTmb })).toBe(
      `member-write-inflight:${upperTeam.toLowerCase()}:${upperTmb.toLowerCase()}`
    );

    const mock = createInMemoryAdapter();
    const barrier = new MemberWriteBarrier({ redis: mock, logger });

    await expect(
      barrier.withWriteSlot({ teamId: '', tmbId: upperTmb, fn: async () => 'x' })
    ).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    // renewIntervalMs 必须严格小于 ttlMs / 3。
    await expect(
      barrier.withWriteSlot({
        teamId: upperTeam,
        tmbId: upperTmb,
        ttlMs: 300,
        renewIntervalMs: 100,
        fn: async () => 'x'
      })
    ).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    await expect(
      barrier.withLeaveFence({
        teamId: upperTeam,
        tmbId: upperTmb,
        ttlMs: 300,
        renewIntervalMs: 120,
        fn: async () => 'x'
      })
    ).rejects.toBeInstanceOf(RedisInvalidArgumentError);
  });

  it('fails closed on Redis acquire errors and invalid script responses', async () => {
    const failingRedis = {
      evalScript: vi.fn().mockRejectedValueOnce(new Error('redis down'))
    };
    const barrier = new MemberWriteBarrier({ redis: failingRedis, logger });

    await expect(
      barrier.withWriteSlot({
        teamId: 'team-err',
        tmbId: 'tmb-err',
        fn: async () => 'never'
      })
    ).rejects.toBeInstanceOf(RedisLeaseAcquireError);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    failingRedis.evalScript.mockResolvedValueOnce('unexpected');
    await expect(
      barrier.withWriteSlot({
        teamId: 'team-err',
        tmbId: 'tmb-err',
        fn: async () => 'never'
      })
    ).rejects.toBeInstanceOf(RedisInvalidResponseError);
  });

  it('logs warning on release failure without masking primary return value or error', async () => {
    const mock = createInMemoryAdapter();
    let releaseFails = false;
    const wrappedRedis = {
      evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
        if (releaseFails && input.script.includes('exit-write')) {
          throw new Error('release network blip');
        }
        return mock.evalScript(input);
      })
    };
    const barrier = new MemberWriteBarrier({ redis: wrappedRedis, logger });

    releaseFails = true;
    await expect(
      barrier.withWriteSlot({
        teamId: 'team-rel',
        tmbId: 'tmb-rel',
        fn: async () => 'committed-value'
      })
    ).resolves.toBe('committed-value');
    expect(logger.warn).toHaveBeenCalledWith(
      'Member write barrier release failed',
      expect.objectContaining({ error: expect.any(Error) })
    );

    logger.warn.mockClear();
    await expect(
      barrier.withWriteSlot({
        teamId: 'team-rel',
        tmbId: 'tmb-rel',
        fn: async () => {
          throw new Error('business-failure');
        }
      })
    ).rejects.toThrow('business-failure');
    expect(logger.warn).toHaveBeenCalledWith(
      'Member write barrier release failed',
      expect.objectContaining({ error: expect.any(Error) })
    );
  });
});

const redisUrl = process.env.REDIS_URL || process.env.REDIS_INTEGRATION_URL;
const describeRealRedis = redisUrl ? describe : describe.skip;

describeRealRedis('MemberWriteBarrier real Redis 7 integration', () => {
  const testRunId = `${process.pid}-${Date.now()}`;
  const teamId = `507f1f77bcf86cd7994390a1`;
  const mkTmb = (suffix: string) => `tmb-${testRunId}-${suffix}`;
  const cleanupLogicalKeys: string[] = [];
  const logger = { warn: vi.fn() };

  let client: Redis;
  let adapter: RedisCacheAdapter;
  let barrier: MemberWriteBarrier;

  const trackTarget = (target: { teamId: string; tmbId: string }) => {
    cleanupLogicalKeys.push(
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
    if (cleanupLogicalKeys.length > 0) {
      await client.del(...cleanupLogicalKeys);
    }
    await client.quit();
  });

  it('allows 10 concurrent write slots for the same active member with zero serialization', async () => {
    const target = trackTarget({ teamId, tmbId: mkTmb('concurrent-10') });
    const allEntered = createDeferred();
    const releaseAll = createDeferred();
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

    // 10 路必须同时位于临界区内，若发生串行化则 allEntered 永远不会达成。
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

    const fenceEntered = createDeferred();
    const releaseFence = createDeferred();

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

    // A 被栅栏拦截，同团队 B 零阻塞正常并发写入。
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
    const inFlightEntered = createDeferred();
    const releaseInFlight = createDeferred();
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

    // 等待离职栅栏落盘，此时后续新写入立即被拒，但先进入的 writePromise 仍在途。
    await vi.waitFor(async () => {
      expect(await client.exists(toPhysicalRedisKey(getMemberWriteFenceKey(target)))).toBe(1);
    });
    expect(events).toEqual(['write-entered']);

    await expect(
      barrier.withWriteSlot({ ...target, fn: async () => 'late-write' })
    ).rejects.toBeInstanceOf(MemberWriteBarrierFencedError);

    // 放行在途写后，离职栅栏排空并紧接着执行。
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

    // 写入远早于 Redis 服务端当前时间的过期残骸 token（模拟进程崩溃未执行 finally）。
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
    const entered = createDeferred();
    const release = createDeferred();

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

    // 排空超时退出后必须已释放 fenceKey，允许成员继续正常写入。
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
    const entered = createDeferred();
    const releaseFirst = createDeferred();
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

    // 1. 不等待立即失败。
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

    // 2. 等待首持有者释放后，第二持有者顺利抢占成功。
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

    // 3. 验证失租旧持有者退出 finally 时绝不误删新持有者的 fenceToken。
    const lostEntered = createDeferred();
    const releaseLost = createDeferred();
    const oldHolder = barrier.withLeaveFence({
      ...target,
      ttlMs: 300,
      renewIntervalMs: 40,
      fn: async ({ signal }) => {
        lostEntered.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await releaseLost.promise;
      }
    });
    await lostEntered.promise;
    // 人为覆写为新持有者的 token，模拟旧持有者失租被接管。
    await client.set(fencePhysical, 'replacement-fence-token', 'PX', 5_000);
    releaseLost.resolve();
    await expect(oldHolder).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(await client.get(fencePhysical)).toBe('replacement-fence-token');
  });

  it('renews write slot via heartbeat and aborts signal / throws RedisLeaseLostError when token is lost', async () => {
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

    // 2. token 被外部删除后，下一次心跳触发 signal 中止并使 assertValid 抛 RedisLeaseLostError。
    const entered = createDeferred();
    let abortedReason: unknown;
    await expect(
      barrier.withWriteSlot({
        ...target,
        ttlMs: 400,
        renewIntervalMs: 40,
        fn: async ({ signal, assertValid }) => {
          entered.resolve();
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
  });
});
