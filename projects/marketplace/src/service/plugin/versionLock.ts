import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MongoMarketplaceVersionLock } from '../mongo/models/versionLock';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.MODULE.API);

export const DEFAULT_VERSION_LOCK_TTL_MS = 30_000;
// 心跳间隔严格小于 TTL 的 1/3（30_000 / 3 = 10_000），保证过期前至少有两次续租机会。
export const DEFAULT_VERSION_LOCK_RENEW_INTERVAL_MS = 8_000;
export const DEFAULT_VERSION_LOCK_WAIT_TIMEOUT_MS = 60_000;
export const DEFAULT_VERSION_LOCK_RETRY_BASE_MS = 50;
export const DEFAULT_VERSION_LOCK_RETRY_MAX_MS = 150;

/**
 * 分布式版本锁异常基类（等待超时或租约失效），统一映射为 503 避免与 409 ETag 冲突混淆。
 */
export class MarketplaceVersionLockError extends Error {
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceVersionLockError';
  }
}

export class MarketplaceVersionLockTimeoutError extends MarketplaceVersionLockError {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceVersionLockTimeoutError';
  }
}

export class MarketplaceVersionLockLostError extends MarketplaceVersionLockError {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceVersionLockLostError';
  }
}

export type VersionLockContext = {
  lockKey: string;
  ownerToken: string;
  /** 本地快速检查当前租约是否已被标记失效或超过本地估算下界。 */
  assertLeaseValid: () => void;
  /** 向 MongoDB 服务端核验当前 ownerToken 仍持有未过期租约并顺延租期，失租时立即抛 503。 */
  assertLeaseHeld: () => Promise<void>;
};

export type WithMarketplaceVersionLockOptions = {
  pluginId: string;
  version: string;
  ttlMs?: number;
  renewIntervalMs?: number;
  waitTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export const getMarketplaceVersionLockKey = ({
  pluginId,
  version
}: {
  pluginId: string;
  version: string;
}) => JSON.stringify([pluginId, version]);

const isNonNullObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

/** 识别 MongoDB 唯一键冲突（E11000 / DuplicateKey），兼容驱动与 Mongoose 包装错误。 */
const isMongoDuplicateKeyError = (error: unknown, depth = 0): boolean => {
  if (depth > 3 || !isNonNullObject(error)) return false;

  const code: unknown = Reflect.get(error, 'code');
  const codeName: unknown = Reflect.get(error, 'codeName');
  if (code === 11000 || codeName === 'DuplicateKey') {
    return true;
  }

  for (const key of ['err', 'errorResponse', 'cause'] as const) {
    if (key in error) {
      const nested: unknown = Reflect.get(error, key);
      if (nested !== error && isMongoDuplicateKeyError(nested, depth + 1)) {
        return true;
      }
    }
  }

  return false;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * 尝试在 MongoDB 中原子获取指定版本锁：
 * 1) 先无 upsert 抢占已过期或 expiredTime 字段损坏的旧锁（MongoDB 禁止 upsert 查询使用 $expr）；
 * 2) 再在不存在活跃锁时执行条件 upsert 插入，依托内建 _id_ 唯一索引在竞争失败触发 E11000 时返回 false。
 * 全程采用服务端 $$NOW，消除多实例宿主机时钟偏差。
 */
const tryAcquireVersionLock = async ({
  lockKey,
  ownerToken,
  ttlMs
}: {
  lockKey: string;
  ownerToken: string;
  ttlMs: number;
}): Promise<boolean> => {
  const preempted = await MongoMarketplaceVersionLock.findOneAndUpdate(
    {
      _id: lockKey,
      $expr: {
        $or: [{ $ne: [{ $type: '$expiredTime' }, 'date'] }, { $lte: ['$expiredTime', '$$NOW'] }]
      }
    },
    [
      {
        $set: {
          expiredTime: { $add: ['$$NOW', ttlMs] },
          ownerToken: { $literal: ownerToken }
        }
      }
    ],
    {
      returnDocument: 'after',
      setDefaultsOnInsert: false
    }
  ).lean();

  if (preempted !== null) {
    return true;
  }

  try {
    const created = await MongoMarketplaceVersionLock.findOneAndUpdate(
      {
        _id: lockKey,
        expiredTime: { $exists: false }
      },
      [
        {
          $set: {
            expiredTime: { $add: ['$$NOW', ttlMs] },
            ownerToken: { $literal: ownerToken }
          }
        }
      ],
      {
        upsert: true,
        returnDocument: 'after',
        setDefaultsOnInsert: false
      }
    ).lean();

    return created !== null;
  } catch (error) {
    if (isMongoDuplicateKeyError(error)) {
      return false;
    }
    throw error;
  }
};

/**
 * 基于 MongoDB 共享集合的跨进程插件版本分布式租约锁。
 * 覆盖写对象到提交索引、删索引到清理对象全流程，支持自动续租、失效检测与按 ownerToken 安全释放。
 */
export const withMarketplaceVersionLock = async <T>(
  {
    pluginId,
    version,
    ttlMs = DEFAULT_VERSION_LOCK_TTL_MS,
    renewIntervalMs = DEFAULT_VERSION_LOCK_RENEW_INTERVAL_MS,
    waitTimeoutMs = DEFAULT_VERSION_LOCK_WAIT_TIMEOUT_MS,
    retryBaseMs = DEFAULT_VERSION_LOCK_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_VERSION_LOCK_RETRY_MAX_MS
  }: WithMarketplaceVersionLockOptions,
  fn: (context: VersionLockContext) => Promise<T>
): Promise<T> => {
  const lockKey = getMarketplaceVersionLockKey({ pluginId, version });
  const ownerToken = randomUUID();
  const waitDeadline = performance.now() + waitTimeoutMs;
  // 心跳间隔严格小于 TTL 的 1/3，确保租约到期前至少具备两次以上续租窗口。
  const maxRenewIntervalMs = Math.max(1, Math.ceil(ttlMs / 3) - 1);
  const effectiveRenewIntervalMs = Math.max(1, Math.min(renewIntervalMs, maxRenewIntervalMs));

  let leaseDeadline = 0;
  let acquired = false;

  while (!acquired) {
    const attemptStartedAt = performance.now();
    acquired = await tryAcquireVersionLock({ lockKey, ownerToken, ttlMs });
    if (acquired) {
      // 以请求发起时的单调时钟估算本地到期下界，避免网络抖动或宿主机校时高估剩余租约时长。
      leaseDeadline = attemptStartedAt + ttlMs;
      break;
    }

    const remainingMs = waitDeadline - performance.now();
    if (remainingMs <= 0) {
      throw new MarketplaceVersionLockTimeoutError(
        `Marketplace version lock busy for ${pluginId}@${version}`
      );
    }

    const jitterSpan = Math.max(0, retryMaxMs - retryBaseMs);
    const delayMs = Math.min(
      remainingMs,
      retryBaseMs + Math.floor(Math.random() * (jitterSpan + 1))
    );
    await sleep(delayMs);
  }

  let active = true;
  let leaseLostError: MarketplaceVersionLockLostError | undefined;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let renewalInFlight: Promise<void> | undefined;

  const markLeaseLost = () => {
    leaseLostError ??= new MarketplaceVersionLockLostError(
      `Marketplace version lock lost for ${pluginId}@${version}`
    );
    return leaseLostError;
  };

  const assertLeaseValid = () => {
    if (!leaseLostError && performance.now() >= leaseDeadline) {
      markLeaseLost();
    }
    if (leaseLostError) {
      throw leaseLostError;
    }
  };

  const renewLeaseOnServer = async (): Promise<boolean> => {
    const renewStartedAt = performance.now();
    const renewed = await MongoMarketplaceVersionLock.findOneAndUpdate(
      {
        _id: lockKey,
        ownerToken,
        $expr: { $gt: ['$expiredTime', '$$NOW'] }
      },
      [
        {
          $set: {
            expiredTime: { $add: ['$$NOW', ttlMs] }
          }
        }
      ],
      {
        returnDocument: 'after'
      }
    ).lean();

    if (renewed !== null) {
      leaseDeadline = Math.max(leaseDeadline, renewStartedAt + ttlMs);
      return true;
    }

    markLeaseLost();
    return false;
  };

  const assertLeaseHeld = async () => {
    assertLeaseValid();
    const renewed = await renewLeaseOnServer();
    if (!renewed) {
      logger.warning('Marketplace version lock ownership check failed (lease lost)', {
        pluginId,
        version,
        lockKey
      });
      throw markLeaseLost();
    }
  };

  const clearRenewTimer = () => {
    if (renewTimer !== undefined) {
      clearTimeout(renewTimer);
      renewTimer = undefined;
    }
  };

  const scheduleRenew = () => {
    clearRenewTimer();
    if (!active || leaseLostError) return;

    renewTimer = setTimeout(() => {
      renewTimer = undefined;
      if (!active || leaseLostError) return;

      const promise = renewLeaseOnServer()
        .then((renewed) => {
          if (!active) return;
          if (renewed) {
            scheduleRenew();
            return;
          }
          logger.warning('Marketplace version lock renewal rejected (lease lost)', {
            pluginId,
            version,
            lockKey
          });
        })
        .catch((error) => {
          if (!active) return;
          logger.warning('Marketplace version lock renewal failed', {
            pluginId,
            version,
            lockKey,
            error
          });
          if (performance.now() >= leaseDeadline) {
            markLeaseLost();
          } else {
            scheduleRenew();
          }
        })
        .finally(() => {
          if (renewalInFlight === promise) {
            renewalInFlight = undefined;
          }
        });

      renewalInFlight = promise;
    }, effectiveRenewIntervalMs);

    renewTimer.unref?.();
  };

  scheduleRenew();

  try {
    return await fn({ lockKey, ownerToken, assertLeaseValid, assertLeaseHeld });
  } finally {
    active = false;
    clearRenewTimer();

    if (renewalInFlight) {
      await renewalInFlight.catch(() => {});
    }

    try {
      await MongoMarketplaceVersionLock.deleteOne({ _id: lockKey, ownerToken });
    } catch (error) {
      logger.warning('Release marketplace version lock failed', {
        pluginId,
        version,
        lockKey,
        error
      });
    }
  }
};
