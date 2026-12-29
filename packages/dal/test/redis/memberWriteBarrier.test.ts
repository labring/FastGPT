import { performance } from 'node:perf_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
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

/** 按 Redis Cluster 规范提取 Hash Tag 并计算 CRC16-XMODEM % 16384 槽位。 */
const computeRedisClusterSlot = (physicalKey: string): number => {
  const open = physicalKey.indexOf('{');
  const close = open >= 0 ? physicalKey.indexOf('}', open + 1) : -1;
  const hashInput =
    open >= 0 && close > open + 1 ? physicalKey.slice(open + 1, close) : physicalKey;
  const bytes = Buffer.from(hashInput, 'utf8');
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0x3fff;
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
    vi.restoreAllMocks();
    logger.warn.mockClear();
  });

  it('produces same-slot Redis Cluster hash-tag keys for fence and inflight keys and normalizes entity IDs', () => {
    const samples = [
      { teamId: '507F1F77BCF86CD799439011', tmbId: '507F1F77BCF86CD799439012' },
      { teamId: '65f1a2b3c4d5e6f708192a3b', tmbId: '65f1a2b3c4d5e6f708192a3c' },
      // 含大括号/冒号/通配符的异常标识也必须被安全编码，保证外层 Hash Tag 唯一且双键同槽。
      { teamId: 'team:{injected}', tmbId: 'tmb:*}?[' }
    ];

    for (const target of samples) {
      const fenceLogical = getMemberWriteFenceKey(target);
      const inflightLogical = getMemberWriteInflightKey(target);
      const fencePhysical = toPhysicalRedisKey(fenceLogical);
      const inflightPhysical = toPhysicalRedisKey(inflightLogical);

      expect(fenceLogical.startsWith('member-write-fence:{')).toBe(true);
      expect(inflightLogical.startsWith('member-write-inflight:{')).toBe(true);
      expect(fencePhysical.endsWith('}')).toBe(true);
      expect(inflightPhysical.endsWith('}')).toBe(true);
      // 两个物理 key 的 CRC16-XMODEM 槽位必须严格相等，满足 Redis Cluster 多键原子 Lua 脚本约束。
      expect(computeRedisClusterSlot(fencePhysical)).toBe(
        computeRedisClusterSlot(inflightPhysical)
      );
    }

    const upperTeam = '507F1F77BCF86CD799439011';
    const upperTmb = '507F1F77BCF86CD799439012';
    expect(getMemberWriteFenceKey({ teamId: upperTeam, tmbId: upperTmb })).toBe(
      `member-write-fence:{${upperTeam.toLowerCase()}:${upperTmb.toLowerCase()}}`
    );
    expect(getMemberWriteInflightKey({ teamId: upperTeam, tmbId: upperTmb })).toBe(
      `member-write-inflight:{${upperTeam.toLowerCase()}:${upperTmb.toLowerCase()}}`
    );
  });

  it('validates target arguments and heartbeat timing constraints', async () => {
    const mock = createInMemoryAdapter();
    const barrier = new MemberWriteBarrier({ redis: mock, logger });

    await expect(
      barrier.withWriteSlot({ teamId: '', tmbId: 'tmb-1', fn: async () => 'x' })
    ).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    // renewIntervalMs 必须严格小于 ttlMs / 3。
    await expect(
      barrier.withWriteSlot({
        teamId: 'team-1',
        tmbId: 'tmb-1',
        ttlMs: 300,
        renewIntervalMs: 100,
        fn: async () => 'x'
      })
    ).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    await expect(
      barrier.withLeaveFence({
        teamId: 'team-1',
        tmbId: 'tmb-1',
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

  it('preserves committed return value and original error (including unknown commit outcome) when lease is lost after commit or during failure', async () => {
    const mock = createInMemoryAdapter();
    const barrier = new MemberWriteBarrier({ redis: mock, logger });
    const target = { teamId: 'team-post-loss', tmbId: 'tmb-post-loss' };
    const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(target));

    // 1. 回调正常返回（代表数据库事务已提交），即使提交后才检测到失租，也必须保留返回值且记高优 warn，严禁抛 RedisLeaseLostError。
    const committed = await barrier.withWriteSlot({
      ...target,
      ttlMs: 120,
      renewIntervalMs: 25,
      fn: async ({ signal, assertValid }) => {
        // 模拟提交前校验通过。
        assertValid();
        // 模拟事务提交期间租约被移除并由心跳检测到失租。
        mock.zsets.delete(inflightPhysical);
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'committed-id';
      }
    });
    expect(committed).toBe('committed-id');
    expect(logger.warn).toHaveBeenCalledWith(
      'Member write barrier lease lost after callback completed; preserving committed result',
      expect.objectContaining({ key: getMemberWriteInflightKey(target) })
    );

    // 2. 回调抛出提交结果未知异常，同时租约失效：必须原样透传 DbTransactionOutcomeUnknownError，绝不被 RedisLeaseLostError 覆盖。
    logger.warn.mockClear();
    const unknownOutcomeErr = new DbTransactionOutcomeUnknownError({
      dialect: 'mongo',
      datasource: 'main',
      message: 'commit timeout after send'
    });
    await expect(
      barrier.withWriteSlot({
        ...target,
        ttlMs: 120,
        renewIntervalMs: 25,
        fn: async ({ signal }) => {
          mock.zsets.delete(inflightPhysical);
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw unknownOutcomeErr;
        }
      })
    ).rejects.toBe(unknownOutcomeErr);
    expect(logger.warn).toHaveBeenCalledWith(
      'Member write barrier lease was lost while callback failed; preserving original error',
      expect.objectContaining({ error: unknownOutcomeErr })
    );
  });

  it('uses monotonic performance.now() for wait/drain deadlines and fails closed when single acquire RTT exceeds ttlMs', async () => {
    const mock = createInMemoryAdapter();
    let monotonicNow = 1_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow);

    try {
      // 1. 单次抢占栅栏 RTT 超过 ttlMs 时，不得进入业务回调，直接释放栅栏并抛 RedisLeaseLostError。
      const slowAcquireRedis = {
        evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
          const res = await mock.evalScript(input);
          if (input.script.includes('acquire-or-renew-fence')) {
            monotonicNow += 500;
          }
          return res;
        })
      };
      const slowBarrier = new MemberWriteBarrier({ redis: slowAcquireRedis, logger });
      const target = { teamId: 'team-rtt', tmbId: 'tmb-rtt' };
      const fn = vi.fn(async () => 'should-not-run');

      await expect(
        slowBarrier.withLeaveFence({
          ...target,
          ttlMs: 300,
          renewIntervalMs: 50,
          fn
        })
      ).rejects.toBeInstanceOf(RedisLeaseLostError);
      expect(fn).not.toHaveBeenCalled();
      expect(mock.strings.has(toPhysicalRedisKey(getMemberWriteFenceKey(target)))).toBe(false);

      // 2. 排空轮询在 Redis 返回后若已超出 drainDeadline，立即释放栅栏并抛 MemberWriteBarrierDrainTimeoutError。
      const drainTarget = { teamId: 'team-drain', tmbId: 'tmb-drain' };
      const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(drainTarget));
      mock.zsets.set(inflightPhysical, new Map([['stuck-token', Date.now() + 60_000]]));

      let pollCount = 0;
      const drainRedis = {
        evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
          const res = await mock.evalScript(input);
          if (input.script.includes('acquire-or-renew-fence')) {
            pollCount += 1;
            if (pollCount === 2) {
              monotonicNow += 250;
            }
          }
          return res;
        })
      };
      const drainBarrier = new MemberWriteBarrier({ redis: drainRedis, logger });
      await expect(
        drainBarrier.withLeaveFence({
          ...drainTarget,
          ttlMs: 5_000,
          drainTimeoutMs: 200,
          pollIntervalMs: 10,
          fn: async () => 'never'
        })
      ).rejects.toBeInstanceOf(MemberWriteBarrierDrainTimeoutError);
      expect(pollCount).toBe(2);
      expect(mock.strings.has(toPhysicalRedisKey(getMemberWriteFenceKey(drainTarget)))).toBe(false);

      // 3. 迟到的成功响应超 deadline：
      // 3a. 排空最后一次轮询返回 0（已清零）但响应到达时已超过 drainDeadline，必须释放栅栏且不进入 fn。
      const lateDrainTarget = { teamId: 'team-late-drain', tmbId: 'tmb-late-drain' };
      const lateInflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(lateDrainTarget));
      mock.zsets.set(lateInflightPhysical, new Map([['draining-token', Date.now() + 60_000]]));
      let lateDrainPolls = 0;
      const lateDrainFn = vi.fn(async () => 'should-not-run');
      const lateDrainRedis = {
        evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
          if (input.script.includes('acquire-or-renew-fence')) {
            lateDrainPolls += 1;
            if (lateDrainPolls === 2) {
              // 模拟在途写入刚结束，但该次 Redis 响应返回时已超出 drainDeadline。
              mock.zsets.delete(lateInflightPhysical);
              monotonicNow += 250;
            }
          }
          return mock.evalScript(input);
        })
      };
      const lateDrainBarrier = new MemberWriteBarrier({ redis: lateDrainRedis, logger });
      await expect(
        lateDrainBarrier.withLeaveFence({
          ...lateDrainTarget,
          ttlMs: 5_000,
          drainTimeoutMs: 200,
          pollIntervalMs: 10,
          fn: lateDrainFn
        })
      ).rejects.toBeInstanceOf(MemberWriteBarrierDrainTimeoutError);
      expect(lateDrainFn).not.toHaveBeenCalled();
      expect(mock.strings.has(toPhysicalRedisKey(getMemberWriteFenceKey(lateDrainTarget)))).toBe(
        false
      );

      // 3b. 抢占栅栏在 waitFenceTimeoutMs > 0 下迟到返回成功（超过 waitFenceDeadline），必须释放栅栏且不进入 fn；
      //     但 waitFenceTimeoutMs: 0 仍允许首次立即尝试成功。
      const lateAcquireTarget = { teamId: 'team-late-acquire', tmbId: 'tmb-late-acquire' };
      const lateAcquireFn = vi.fn(async () => 'should-not-run');
      const lateAcquireRedis = {
        evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
          const res = await mock.evalScript(input);
          if (input.script.includes('acquire-or-renew-fence')) {
            monotonicNow += 150;
          }
          return res;
        })
      };
      const lateAcquireBarrier = new MemberWriteBarrier({ redis: lateAcquireRedis, logger });
      await expect(
        lateAcquireBarrier.withLeaveFence({
          ...lateAcquireTarget,
          ttlMs: 5_000,
          waitFenceTimeoutMs: 100,
          fn: lateAcquireFn
        })
      ).rejects.toBeInstanceOf(MemberWriteBarrierFenceUnavailableError);
      expect(lateAcquireFn).not.toHaveBeenCalled();
      expect(mock.strings.has(toPhysicalRedisKey(getMemberWriteFenceKey(lateAcquireTarget)))).toBe(
        false
      );

      await expect(
        lateAcquireBarrier.withLeaveFence({
          ...lateAcquireTarget,
          ttlMs: 5_000,
          waitFenceTimeoutMs: 0,
          fn: async () => 'immediate-ok'
        })
      ).resolves.toBe('immediate-ok');

      // 4. 等待被占用的栅栏时达到 waitFenceTimeoutMs 立即失败，不无限重试。
      const busyTarget = { teamId: 'team-busy', tmbId: 'tmb-busy' };
      mock.strings.set(toPhysicalRedisKey(getMemberWriteFenceKey(busyTarget)), 'other-holder');
      const waitBarrier = new MemberWriteBarrier({ redis: mock, logger });
      await expect(
        waitBarrier.withLeaveFence({
          ...busyTarget,
          ttlMs: 5_000,
          waitFenceTimeoutMs: 0,
          fn: async () => 'never'
        })
      ).rejects.toBeInstanceOf(MemberWriteBarrierFenceUnavailableError);

      await expect(
        waitBarrier.withWriteSlot({
          ...busyTarget,
          fn: async () => 'fenced'
        })
      ).rejects.toBeInstanceOf(MemberWriteBarrierFencedError);
    } finally {
      perfSpy.mockRestore();
    }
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

  it('verifies live Redis token ownership on verifyValid for both write slots and leave fences without waiting for heartbeat', async () => {
    const mock = createInMemoryAdapter();
    const barrier = new MemberWriteBarrier({ redis: mock, logger });

    // 1. 写槽位在远早于 5s 心跳间隔时键被删除，verifyValid 立即向 Redis 核验并抛出 RedisLeaseLostError。
    const writeTarget = { teamId: 'team-verify-w', tmbId: 'tmb-verify-w' };
    const inflightPhysical = toPhysicalRedisKey(getMemberWriteInflightKey(writeTarget));
    let writeSignal: AbortSignal | undefined;
    await expect(
      barrier.withWriteSlot({
        ...writeTarget,
        ttlMs: 30_000,
        renewIntervalMs: 5_000,
        fn: async ({ signal, verifyValid }) => {
          writeSignal = signal;
          await verifyValid();
          expect(signal.aborted).toBe(false);
          mock.zsets.delete(inflightPhysical);
          await verifyValid();
          return 'never';
        }
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(writeSignal?.aborted).toBe(true);
    expect(writeSignal?.reason).toBeInstanceOf(RedisLeaseLostError);

    // 2. 离职栅栏在远早于 5s 心跳间隔时键被替换或删除，verifyValid 立即运行 renew-fence 并抛出 RedisLeaseLostError。
    const fenceTarget = { teamId: 'team-verify-f', tmbId: 'tmb-verify-f' };
    const fencePhysical = toPhysicalRedisKey(getMemberWriteFenceKey(fenceTarget));
    let fenceSignal: AbortSignal | undefined;
    await expect(
      barrier.withLeaveFence({
        ...fenceTarget,
        ttlMs: 30_000,
        renewIntervalMs: 5_000,
        fn: async ({ signal, verifyValid }) => {
          fenceSignal = signal;
          await verifyValid();
          expect(signal.aborted).toBe(false);
          mock.strings.set(fencePhysical, 'other-token');
          await verifyValid();
          return 'never';
        }
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(fenceSignal?.aborted).toBe(true);
    expect(fenceSignal?.reason).toBeInstanceOf(RedisLeaseLostError);

    // 3. verifyValid 执行 Redis 脚本抛底层异常时，立即标记失租、中止 signal 并抛 RedisLeaseLostError。
    let failRenew = false;
    const flakyRedis = {
      evalScript: vi.fn(async (input: Parameters<typeof mock.evalScript>[0]) => {
        if (failRenew && input.script.includes('renew-write')) {
          throw new Error('redis timeout');
        }
        return mock.evalScript(input);
      })
    };
    const flakyBarrier = new MemberWriteBarrier({ redis: flakyRedis, logger });
    let errSignal: AbortSignal | undefined;
    await expect(
      flakyBarrier.withWriteSlot({
        teamId: 'team-verify-err',
        tmbId: 'tmb-verify-err',
        ttlMs: 30_000,
        renewIntervalMs: 5_000,
        fn: async ({ signal, verifyValid }) => {
          errSignal = signal;
          failRenew = true;
          await verifyValid();
          return 'never';
        }
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);
    expect(errSignal?.aborted).toBe(true);
  });
});
