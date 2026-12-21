import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { LeaseCache, type LeaseCacheOptions, type RedisLeaseContext } from '../caches/lease';
import { createRedisLogicalKey } from '../runtime/keyspace';

export const QUOTA_LOCK_TTL_MS = 30_000;
export const QUOTA_LOCK_WAIT_TIMEOUT_MS = 15_000;
export const QUOTA_LOCK_RETRY_INTERVAL_MS = 50;

export type QuotaLockResource = 'app' | 'tool' | 'appFolder' | 'dataset' | 'datasetFolder';

export type QuotaLockScope =
  | { scope: 'team'; teamId: string; resource: QuotaLockResource }
  | { scope: 'instance'; resource: QuotaLockResource };

export type QuotaLockOptions = {
  leaseCache?: LeaseCache;
  ttlMs?: number;
  waitTimeoutMs?: number;
  retryIntervalMs?: number;
} & LeaseCacheOptions;

/** 生成资源配额锁的逻辑 key；segment 经 RFC3986 编码，避免不同租户或通配符碰撞。 */
export const getQuotaLockKey = (target: QuotaLockScope) =>
  target.scope === 'instance'
    ? createRedisLogicalKey({
        namespace: 'quota:instance',
        segments: [target.resource]
      })
    : createRedisLogicalKey({
        namespace: 'quota:team',
        segments: [normalizeEntityId(String(target.teamId)), target.resource]
      });

/**
 * 资源配额串行锁（DAL 层统一声明）。
 *
 * 复用 `LeaseCache.withConcurrency`（concurrency=1）提供排队等待、自动续租与失租校验，
 * 业务层只需按资源域调用，不直接拼装 Redis key 或维护锁参数。
 */
export class QuotaLock {
  private readonly leaseCache: LeaseCache;
  private readonly ttlMs: number;
  private readonly waitTimeoutMs: number;
  private readonly retryIntervalMs: number;

  constructor({
    leaseCache,
    ttlMs = QUOTA_LOCK_TTL_MS,
    waitTimeoutMs = QUOTA_LOCK_WAIT_TIMEOUT_MS,
    retryIntervalMs = QUOTA_LOCK_RETRY_INTERVAL_MS,
    ...leaseOptions
  }: QuotaLockOptions = {}) {
    this.leaseCache = leaseCache ?? new LeaseCache(leaseOptions);
    this.ttlMs = ttlMs;
    this.waitTimeoutMs = waitTimeoutMs;
    this.retryIntervalMs = retryIntervalMs;
  }

  /** 在单把配额锁保护下串行执行「配额校验 + 事务写入」临界区。 */
  async withLock<T>(
    target: QuotaLockScope,
    fn: (context: RedisLeaseContext) => Promise<T>
  ): Promise<T> {
    return this.leaseCache.withConcurrency({
      key: getQuotaLockKey(target),
      label: `quota:${target.scope}:${target.resource}`,
      concurrency: 1,
      ttlMs: this.ttlMs,
      waitTimeoutMs: this.waitTimeoutMs,
      retryIntervalMs: this.retryIntervalMs,
      fn
    });
  }
}

export const quotaLock = new QuotaLock();
