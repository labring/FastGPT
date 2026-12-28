import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { redisCacheAdapter, type RedisCacheAdapter } from '../adapter';
import {
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  type RedisLeaseContext
} from '../caches/lease';
import { getConfiguredRedisRuntime } from '../runtime/connection';
import {
  RedisError,
  RedisInvalidArgumentError,
  RedisInvalidResponseError
} from '../runtime/errors';
import { createRedisLogicalKey } from '../runtime/keyspace';
import { NonNegativeSafeIntegerSchema } from '../runtime/schema';
import { parsePositiveInteger } from '../runtime/validation';
import type { RedisCacheLogger } from '../types';

type MemberWriteBarrierLogger = RedisCacheLogger<'warn'>;
type MemberWriteBarrierRedis = Pick<RedisCacheAdapter, 'evalScript'>;

const silentLogger: MemberWriteBarrierLogger = {
  warn: () => undefined
};

const MAX_TIMER_DELAY_MS = 2_147_483_647;

const DEFAULT_WRITE_TTL_MS = 30_000;
const DEFAULT_FENCE_TTL_MS = 30_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const DEFAULT_WAIT_FENCE_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 25;

/** 本地耗时与超时计算统一使用单调时钟，避免系统时钟回拨/跳变影响租约与排空预算。 */
const nowMs = () => performance.now();

// 1. 若离职栅栏存在立即拒绝新写入；否则以 Redis 服务端 TIME 清理超时残骸并登记当前在途 token。
const ENTER_WRITE_SCRIPT = `
-- member-write-barrier:enter-write
if redis.call("EXISTS", KEYS[1]) == 1 then
  return 0
end
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local ttl = tonumber(ARGV[2])
redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", now)
redis.call("ZADD", KEYS[2], now + ttl, ARGV[1])
local last = redis.call("ZREVRANGE", KEYS[2], 0, 0, "WITHSCORES")
if last[2] then
  redis.call("PEXPIREAT", KEYS[2], last[2])
end
return 1
`;

// 2. 仅当在途 token 仍在且按 Redis 服务端 TIME 未过期时延长 TTL；不拦截早于栅栏进入的在途写入。
const RENEW_WRITE_SCRIPT = `
-- member-write-barrier:renew-write
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local expires = redis.call("ZSCORE", KEYS[1], ARGV[1])
if not expires then
  return 0
end
if tonumber(expires) <= now then
  redis.call("ZREM", KEYS[1], ARGV[1])
  return 0
end
local ttl = tonumber(ARGV[2])
redis.call("ZADD", KEYS[1], now + ttl, ARGV[1])
local last = redis.call("ZREVRANGE", KEYS[1], 0, 0, "WITHSCORES")
if last[2] then
  redis.call("PEXPIREAT", KEYS[1], last[2])
end
return 1
`;

// 3. 精确移除自身在途 token，并同步收敛 ZSET 过期时间或删除空集合。
const EXIT_WRITE_SCRIPT = `
-- member-write-barrier:exit-write
local removed = redis.call("ZREM", KEYS[1], ARGV[1])
local last = redis.call("ZREVRANGE", KEYS[1], 0, 0, "WITHSCORES")
if last[2] then
  redis.call("PEXPIREAT", KEYS[1], last[2])
else
  redis.call("DEL", KEYS[1])
end
return removed
`;

// 4. 原子抢占或续租离职栅栏，并按 Redis 服务端 TIME 清理超时在途残骸后返回剩余在途数。
//    ARGV[3] == "1" 允许首次建栅栏；ARGV[3] == "0" 要求当前已由本 fenceToken 持有（失租返回 -2，被他人占用返回 -1）。
const ACQUIRE_OR_RENEW_FENCE_AND_COUNT_INFLIGHT_SCRIPT = `
-- member-write-barrier:acquire-or-renew-fence
local current = redis.call("GET", KEYS[1])
if current then
  if current ~= ARGV[1] then
    return -1
  end
elseif ARGV[3] ~= "1" then
  return -2
end
local ttl = tonumber(ARGV[2])
redis.call("SET", KEYS[1], ARGV[1], "PX", ttl)
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", now)
local remaining = redis.call("ZCARD", KEYS[2])
if remaining == 0 then
  redis.call("DEL", KEYS[2])
end
return remaining
`;

// 5. 仅当 fenceKey 仍等于自身 fenceToken 时刷新 TTL（用于心跳续租与提交前实时核验持有权）。
const RENEW_FENCE_SCRIPT = `
-- member-write-barrier:renew-fence
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
  return 1
end
return 0
`;

// 6. 仅当 fenceKey 仍等于自身 fenceToken 时删除，避免误删后续持有者。
const RELEASE_FENCE_SCRIPT = `
-- member-write-barrier:release-fence
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export class MemberWriteBarrierFencedError extends RedisError {
  constructor({ teamId, tmbId }: { teamId: string; tmbId: string }) {
    super({
      message: `Member write barrier is fenced for team=${teamId} tmb=${tmbId}`,
      code: 'MEMBER_WRITE_BARRIER_FENCED'
    });
  }
}

export class MemberWriteBarrierFenceUnavailableError extends RedisError {
  constructor({ teamId, tmbId }: { teamId: string; tmbId: string }) {
    super({
      message: `Timed out waiting for member leave write fence for team=${teamId} tmb=${tmbId}`,
      code: 'MEMBER_WRITE_BARRIER_FENCE_UNAVAILABLE'
    });
  }
}

export class MemberWriteBarrierDrainTimeoutError extends RedisError {
  constructor({ teamId, tmbId, remaining }: { teamId: string; tmbId: string; remaining: number }) {
    super({
      message: `Timed out draining ${remaining} in-flight member writes for team=${teamId} tmb=${tmbId}`,
      code: 'MEMBER_WRITE_BARRIER_DRAIN_TIMEOUT'
    });
  }
}

type MemberWriteBarrierTarget = {
  teamId: string;
  tmbId: string;
};

type MemberWriteBarrierOptions = {
  redis?: MemberWriteBarrierRedis;
  /** 可选日志端口；缺省惰性复用当前已配置 `RedisRuntime` 的 logger，保持 DAL 零 OTel 直接依赖。 */
  logger?: MemberWriteBarrierLogger;
};

export type MemberWriteBarrierContext = RedisLeaseContext & {
  /**
   * 向 Redis 实时核实当前写槽位 / 离职栅栏 token 仍被本实例持有并顺延 TTL。
   * 用于数据库事务提交前 / 直接落库前消除心跳间隔内的失租盲区（如键被删除、驱逐或重启丢失）。
   */
  verifyValid: () => Promise<void>;
};

export type WithLeaveFenceOptions<T> = {
  teamId: string;
  tmbId: string;
  ttlMs?: number;
  renewIntervalMs?: number;
  drainTimeoutMs?: number;
  waitFenceTimeoutMs?: number;
  pollIntervalMs?: number;
  /** 等待被其他离职流程占用的栅栏期间每轮触发，可用于提前复核成员状态并发变更。 */
  onFenceContention?: () => Promise<void>;
  fn: (context: MemberWriteBarrierContext) => Promise<T>;
};

const parseMemberTarget = ({
  teamId,
  tmbId,
  operation
}: MemberWriteBarrierTarget & { operation: string }) => {
  const normalizedTeamId =
    typeof teamId === 'string' && teamId.trim().length > 0 ? normalizeEntityId(teamId.trim()) : '';
  const normalizedTmbId =
    typeof tmbId === 'string' && tmbId.trim().length > 0 ? normalizeEntityId(tmbId.trim()) : '';
  if (!normalizedTeamId || !normalizedTmbId) {
    throw new RedisInvalidArgumentError({
      operation,
      message: 'teamId and tmbId must be non-empty strings'
    });
  }
  return { teamId: normalizedTeamId, tmbId: normalizedTmbId };
};

/**
 * 生成成员离职排空栅栏的逻辑 key：
 * - 按归一化 `teamId + tmbId` 物理隔离，绝不跨成员互斥；
 * - 使用 `{teamId:tmbId}` Hash Tag，保证与在途计数 key 在 Redis Cluster 下落入同一槽位。
 */
export const getMemberWriteFenceKey = (target: { teamId: string; tmbId: string }) => {
  const { teamId, tmbId } = parseMemberTarget({
    ...target,
    operation: 'memberWriteBarrier.key'
  });
  return createRedisLogicalKey({
    namespace: 'member-write-fence',
    hashTagSegments: [teamId, tmbId]
  });
};

/**
 * 生成成员在途资源写入 ZSET 的逻辑 key：
 * 与 `getMemberWriteFenceKey` 共享 `{teamId:tmbId}` Hash Tag，满足 Redis Cluster 多键原子脚本同槽约束。
 */
export const getMemberWriteInflightKey = (target: { teamId: string; tmbId: string }) => {
  const { teamId, tmbId } = parseMemberTarget({
    ...target,
    operation: 'memberWriteBarrier.key'
  });
  return createRedisLogicalKey({
    namespace: 'member-write-inflight',
    hashTagSegments: [teamId, tmbId]
  });
};

const parseNonNegativeInteger = ({
  value,
  operation,
  field
}: {
  value: unknown;
  operation: string;
  field: string;
}) => {
  const parsed = NonNegativeSafeIntegerSchema.safeParse(value);
  if (!parsed.success) {
    throw new RedisInvalidArgumentError({
      operation,
      message: `${field} must be a non-negative safe integer`
    });
  }
  return parsed.data;
};

const parseHeartbeatTiming = ({
  ttlMs,
  renewIntervalMs,
  operation
}: {
  ttlMs: number;
  renewIntervalMs?: number;
  operation: string;
}) => {
  const parsedTtlMs = parsePositiveInteger({ value: ttlMs, operation, field: 'ttlMs' });
  const parsedRenewIntervalMs = parsePositiveInteger({
    value: renewIntervalMs ?? Math.max(1, Math.floor(parsedTtlMs / 6)),
    operation,
    field: 'renewIntervalMs'
  });
  // 心跳间隔必须严格小于 TTL / 3，确保单次续租抖动仍有足够缓冲窗口。
  if (parsedRenewIntervalMs * 3 >= parsedTtlMs) {
    throw new RedisInvalidArgumentError({
      operation,
      message: 'renewIntervalMs must be strictly smaller than ttlMs / 3'
    });
  }
  return { parsedTtlMs, parsedRenewIntervalMs };
};

const sleepMs = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, Math.max(0, Math.min(ms, MAX_TIMER_DELAY_MS)));
  });

/**
 * 团队成员级读-写屏障（Redis 共享在途计数 + 离职排空栅栏）。
 *
 * - 资源创建侧调用 `withWriteSlot`：同成员多路并发互不阻塞，跨成员完全隔离；命中离职栅栏立即拒绝。
 * - 离职侧调用 `withLeaveFence`：先立栅栏拦截所有新创建，再轮询等待先进入的在途创建全部退出后执行离职事务。
 */
export class MemberWriteBarrier {
  private readonly redis: MemberWriteBarrierRedis;
  private readonly logger?: MemberWriteBarrierLogger;

  constructor({ redis = redisCacheAdapter, logger }: MemberWriteBarrierOptions = {}) {
    this.redis = redis;
    this.logger = logger;
  }

  private getLogger(): MemberWriteBarrierLogger {
    return this.logger ?? getConfiguredRedisRuntime()?.getLogger() ?? silentLogger;
  }

  /**
   * 登记单个在途资源写槽位并维持心跳续租：
   * - 同成员并发写入完全共享不互斥；
   * - 若成员已被离职栅栏拦截，直接抛出 `MemberWriteBarrierFencedError`；
   * - 结束时在 `finally` 释放 token，释放失败仅记 warn 不遮蔽主结果。
   */
  async withWriteSlot<T>({
    teamId,
    tmbId,
    ttlMs = DEFAULT_WRITE_TTL_MS,
    renewIntervalMs,
    fn
  }: {
    teamId: string;
    tmbId: string;
    ttlMs?: number;
    renewIntervalMs?: number;
    fn: (context: MemberWriteBarrierContext) => Promise<T>;
  }): Promise<T> {
    const operation = 'memberWriteBarrier.writeSlot';
    const target = parseMemberTarget({ teamId, tmbId, operation });
    const { parsedTtlMs, parsedRenewIntervalMs } = parseHeartbeatTiming({
      ttlMs,
      renewIntervalMs,
      operation
    });
    const fenceKey = getMemberWriteFenceKey(target);
    const inflightKey = getMemberWriteInflightKey(target);
    const label = `member-write-slot:${target.teamId}:${target.tmbId}`;
    const token = randomUUID();

    const acquireStartedAt = nowMs();
    let enteredRaw: unknown;
    try {
      enteredRaw = await this.redis.evalScript({
        script: ENTER_WRITE_SCRIPT,
        keys: [fenceKey, inflightKey],
        args: [token, parsedTtlMs]
      });
    } catch (error) {
      this.getLogger().warn('Member write barrier slot enter failed', {
        key: inflightKey,
        label,
        error
      });
      throw new RedisLeaseAcquireError({ key: inflightKey, label, cause: error });
    }

    if (enteredRaw !== 0 && enteredRaw !== 1) {
      throw new RedisInvalidResponseError({
        operation,
        message: 'Member write barrier enter script returned an unsupported response'
      });
    }
    if (enteredRaw === 0) {
      throw new MemberWriteBarrierFencedError(target);
    }

    return this.runWithHeartbeat({
      key: inflightKey,
      label,
      ttlMs: parsedTtlMs,
      renewIntervalMs: parsedRenewIntervalMs,
      initialExpiresAt: acquireStartedAt + parsedTtlMs,
      renew: async () => {
        const renewed = await this.redis.evalScript({
          script: RENEW_WRITE_SCRIPT,
          keys: [inflightKey],
          args: [token, parsedTtlMs]
        });
        if (renewed !== 0 && renewed !== 1) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Member write barrier renew script returned an unsupported response'
          });
        }
        return renewed === 1;
      },
      release: async () => {
        await this.redis.evalScript({
          script: EXIT_WRITE_SCRIPT,
          keys: [inflightKey],
          args: [token]
        });
      },
      fn
    });
  }

  /**
   * 抢占成员离职排空栅栏，拦截所有后续新创建，排空先进入的在途写入后在心跳保护下执行离职临界区。
   * 排空超时、失租或业务异常均会在 `finally` 中仅释放自身 `fenceToken`，绝不误删他人栅栏。
   */
  async withLeaveFence<T>({
    teamId,
    tmbId,
    ttlMs = DEFAULT_FENCE_TTL_MS,
    renewIntervalMs,
    drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
    waitFenceTimeoutMs = DEFAULT_WAIT_FENCE_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    onFenceContention,
    fn
  }: WithLeaveFenceOptions<T>): Promise<T> {
    const operation = 'memberWriteBarrier.leaveFence';
    const target = parseMemberTarget({ teamId, tmbId, operation });
    const { parsedTtlMs, parsedRenewIntervalMs } = parseHeartbeatTiming({
      ttlMs,
      renewIntervalMs,
      operation
    });
    const parsedDrainTimeoutMs = parsePositiveInteger({
      value: drainTimeoutMs,
      operation,
      field: 'drainTimeoutMs'
    });
    const parsedWaitFenceTimeoutMs = parseNonNegativeInteger({
      value: waitFenceTimeoutMs,
      operation,
      field: 'waitFenceTimeoutMs'
    });
    const parsedPollIntervalMs = parsePositiveInteger({
      value: pollIntervalMs,
      operation,
      field: 'pollIntervalMs'
    });

    const fenceKey = getMemberWriteFenceKey(target);
    const inflightKey = getMemberWriteInflightKey(target);
    const label = `member-leave-fence:${target.teamId}:${target.tmbId}`;
    const fenceToken = randomUUID();

    const evalFenceScript = async (allowCreate: 0 | 1): Promise<number> => {
      const raw = await this.redis.evalScript({
        script: ACQUIRE_OR_RENEW_FENCE_AND_COUNT_INFLIGHT_SCRIPT,
        keys: [fenceKey, inflightKey],
        args: [fenceToken, parsedTtlMs, allowCreate]
      });
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < -2) {
        throw new RedisInvalidResponseError({
          operation,
          message: 'Member write barrier fence script returned an unsupported response'
        });
      }
      return raw;
    };

    const releaseFence = async () => {
      try {
        await this.redis.evalScript({
          script: RELEASE_FENCE_SCRIPT,
          keys: [fenceKey],
          args: [fenceToken]
        });
      } catch (error) {
        this.getLogger().warn('Member write barrier fence release failed', {
          key: fenceKey,
          label,
          error
        });
      }
    };

    // 1. 抢占离职栅栏：被其他离职流程占用时有界等待，Redis 故障 fail-closed 不重试。
    const waitFenceDeadline = nowMs() + parsedWaitFenceTimeoutMs;
    let fenceExpiresAt = 0;
    let remainingInflight = -1;
    while (true) {
      const attemptStartedAt = nowMs();
      let count: number;
      try {
        count = await evalFenceScript(1);
      } catch (error) {
        this.getLogger().warn('Member write barrier fence acquire failed', {
          key: fenceKey,
          label,
          error
        });
        throw new RedisLeaseAcquireError({ key: fenceKey, label, cause: error });
      }
      if (count >= 0) {
        fenceExpiresAt = attemptStartedAt + parsedTtlMs;
        // 若单次 Redis 往返耗时已超过 fence TTL，则不能假定栅栏仍有效，直接清理并 fail-closed。
        if (nowMs() >= fenceExpiresAt) {
          await releaseFence();
          throw new RedisLeaseLostError({ key: fenceKey, label });
        }
        // 非零等待预算下，若最后一次成功抢占返回时已超过 waitFenceDeadline，释放栅栏避免超预算进入临界区。
        if (parsedWaitFenceTimeoutMs > 0 && nowMs() > waitFenceDeadline) {
          await releaseFence();
          throw new MemberWriteBarrierFenceUnavailableError(target);
        }
        remainingInflight = count;
        break;
      }

      if (onFenceContention) {
        await onFenceContention();
      }

      const remainingWaitMs = waitFenceDeadline - nowMs();
      if (remainingWaitMs <= 0) {
        throw new MemberWriteBarrierFenceUnavailableError(target);
      }
      await sleepMs(Math.min(parsedPollIntervalMs, remainingWaitMs));
      if (nowMs() > waitFenceDeadline) {
        throw new MemberWriteBarrierFenceUnavailableError(target);
      }
    }

    // 2. 排空先于栅栏进入的全部在途创建：期间持续以严格 token 匹配续租 fence，防止长排空失租。
    if (remainingInflight > 0) {
      const drainDeadline = nowMs() + parsedDrainTimeoutMs;
      try {
        while (remainingInflight > 0) {
          if (nowMs() >= fenceExpiresAt) {
            throw new RedisLeaseLostError({ key: fenceKey, label });
          }
          const remainingDrainMs = drainDeadline - nowMs();
          if (remainingDrainMs <= 0) {
            throw new MemberWriteBarrierDrainTimeoutError({
              ...target,
              remaining: remainingInflight
            });
          }

          await sleepMs(Math.min(parsedPollIntervalMs, remainingDrainMs));

          const pollStartedAt = nowMs();
          const nextRemaining = await evalFenceScript(0);
          if (nextRemaining < 0) {
            throw new RedisLeaseLostError({ key: fenceKey, label });
          }
          fenceExpiresAt = pollStartedAt + parsedTtlMs;
          remainingInflight = nextRemaining;
          if (nowMs() >= fenceExpiresAt) {
            throw new RedisLeaseLostError({ key: fenceKey, label });
          }
          // 无论最后一次轮询返回 0 还是 >0，只要响应到达时已超出排空预算，均拒绝超预算进入离职临界区。
          if (nowMs() >= drainDeadline) {
            throw new MemberWriteBarrierDrainTimeoutError({
              ...target,
              remaining: remainingInflight
            });
          }
        }
      } catch (error) {
        await releaseFence();
        throw error;
      }
    }

    // 3. 在途写已清零：携带自动续租心跳与实时核验执行离职临界区，退出时保证安全释放栅栏。
    return this.runWithHeartbeat({
      key: fenceKey,
      label,
      ttlMs: parsedTtlMs,
      renewIntervalMs: parsedRenewIntervalMs,
      initialExpiresAt: fenceExpiresAt,
      renew: async () => {
        const renewed = await this.redis.evalScript({
          script: RENEW_FENCE_SCRIPT,
          keys: [fenceKey],
          args: [fenceToken, parsedTtlMs]
        });
        if (renewed !== 0 && renewed !== 1) {
          throw new RedisInvalidResponseError({
            operation,
            message: 'Member write barrier fence renew script returned an unsupported response'
          });
        }
        return renewed === 1;
      },
      release: releaseFence,
      fn
    });
  }

  /**
   * 写槽位与离职栅栏共用同一套心跳续租、提交前实时核验、本地到期看门狗、AbortSignal 与安全释放生命周期。
   *
   * 语义边界（严禁 Redis 租约覆盖数据库真实提交结果）：
   * - 进入 `fn` 前校验本地租约，数据库事务提交前 / 直接落库前由调用方显式执行 `await verifyValid()` 实时核验 Redis 持有权，失租立即拒绝/回滚；
   * - `fn` 正常返回代表数据库事务已提交，若提交后才检测到租约过期仅记高优 warn 并保留已提交结果，
   *   绝不伪造回滚异常触发外层 S3 立即删除等破坏性补偿；
   * - `fn` 抛出任何异常（尤其是 `DbTransactionOutcomeUnknownError`）时原样透传，绝不用失租异常覆盖原错误。
   */
  private async runWithHeartbeat<T>({
    key,
    label,
    ttlMs,
    renewIntervalMs,
    initialExpiresAt,
    renew,
    release,
    fn
  }: {
    key: string;
    label: string;
    ttlMs: number;
    renewIntervalMs: number;
    initialExpiresAt: number;
    renew: () => Promise<boolean>;
    release: () => Promise<void>;
    fn: (context: MemberWriteBarrierContext) => Promise<T>;
  }): Promise<T> {
    let leaseLostError: RedisLeaseLostError | undefined;
    let leaseExpiresAt = initialExpiresAt;
    let active = true;
    let renewalInFlight = false;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    const abortController = new AbortController();

    const clearExpiryTimer = () => {
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer);
        expiryTimer = undefined;
      }
    };

    const clearRenewTimer = () => {
      if (renewTimer !== undefined) {
        clearTimeout(renewTimer);
        renewTimer = undefined;
      }
    };

    const markLeaseLost = () => {
      leaseLostError ??= new RedisLeaseLostError({ key, label });
      clearExpiryTimer();
      clearRenewTimer();
      if (!abortController.signal.aborted) {
        abortController.abort(leaseLostError);
      }
      return leaseLostError;
    };

    const isLeaseExpired = () => Boolean(leaseLostError) || nowMs() >= leaseExpiresAt;

    const assertValid = () => {
      if (!leaseLostError && nowMs() >= leaseExpiresAt) {
        markLeaseLost();
      }
      if (leaseLostError) throw leaseLostError;
    };

    const verifyValid = async () => {
      assertValid();
      const verifyStartedAt = nowMs();
      let verified: boolean;
      try {
        verified = await renew();
      } catch (error) {
        const lost = markLeaseLost();
        this.getLogger().warn('Member write barrier live verify failed', { key, label, error });
        throw lost;
      }
      if (!verified) {
        const lost = markLeaseLost();
        this.getLogger().warn(
          'Member write barrier live verify failed because token no longer matches',
          { key, label }
        );
        throw lost;
      }
      if (leaseLostError) {
        throw leaseLostError;
      }
      const nextExpiresAt = verifyStartedAt + ttlMs;
      if (nowMs() >= nextExpiresAt) {
        throw markLeaseLost();
      }
      leaseExpiresAt = Math.max(leaseExpiresAt, nextExpiresAt);
      scheduleExpiryCheck();
    };

    const scheduleExpiryCheck = () => {
      clearExpiryTimer();
      if (!active || leaseLostError) return;

      const remainingMs = leaseExpiresAt - nowMs();
      if (remainingMs <= 0) {
        markLeaseLost();
        return;
      }

      expiryTimer = setTimeout(
        () => {
          expiryTimer = undefined;
          if (!active || leaseLostError) return;
          if (nowMs() >= leaseExpiresAt) {
            markLeaseLost();
          } else {
            scheduleExpiryCheck();
          }
        },
        Math.max(0, Math.min(remainingMs, MAX_TIMER_DELAY_MS))
      );
      expiryTimer.unref?.();
    };

    const runRenewal = async () => {
      if (!active || leaseLostError || renewalInFlight) return;

      renewalInFlight = true;
      const renewStartedAt = nowMs();
      try {
        const renewed = await renew();
        if (!active || leaseLostError) return;

        if (renewed) {
          const nextExpiresAt = renewStartedAt + ttlMs;
          if (nowMs() >= nextExpiresAt) {
            markLeaseLost();
            return;
          }
          leaseExpiresAt = Math.max(leaseExpiresAt, nextExpiresAt);
          scheduleExpiryCheck();
          return;
        }

        markLeaseLost();
        this.getLogger().warn('Member write barrier renew failed because token no longer matches', {
          key,
          label
        });
      } catch (error) {
        this.getLogger().warn('Member write barrier renew failed', { key, label, error });
        if (nowMs() >= leaseExpiresAt) {
          markLeaseLost();
        }
      } finally {
        renewalInFlight = false;
      }
    };

    const scheduleRenewal = (remainingMs = renewIntervalMs) => {
      clearRenewTimer();
      if (!active || leaseLostError) return;

      const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
      renewTimer = setTimeout(() => {
        renewTimer = undefined;
        if (!active || leaseLostError) return;
        if (remainingMs > MAX_TIMER_DELAY_MS) {
          scheduleRenewal(remainingMs - MAX_TIMER_DELAY_MS);
          return;
        }

        void runRenewal()
          .finally(() => scheduleRenewal())
          .catch((error) => {
            this.getLogger().warn('Member write barrier renewal scheduler failed', {
              key,
              label,
              error
            });
          });
      }, delayMs);
      renewTimer.unref?.();
    };

    scheduleExpiryCheck();
    scheduleRenewal();

    try {
      assertValid();
      const result = await fn({ signal: abortController.signal, assertValid, verifyValid });
      if (isLeaseExpired()) {
        markLeaseLost();
        this.getLogger().warn(
          'Member write barrier lease lost after callback completed; preserving committed result',
          { key, label }
        );
      }
      return result;
    } catch (error) {
      if (isLeaseExpired()) {
        const lost = markLeaseLost();
        if (error !== lost) {
          this.getLogger().warn(
            'Member write barrier lease was lost while callback failed; preserving original error',
            { key, label, error }
          );
        }
      }
      throw error;
    } finally {
      active = false;
      clearRenewTimer();
      clearExpiryTimer();
      try {
        await release();
      } catch (error) {
        this.getLogger().warn('Member write barrier release failed', { key, label, error });
      }
    }
  }
}

export const memberWriteBarrier = new MemberWriteBarrier();
