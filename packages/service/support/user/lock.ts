import { LeaseCache } from '@fastgpt/dal/redis/caches';
import {
  RedisLeaseUnavailableError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches/lease';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

const lockTtlMs = 10 * 60 * 1000;
const defaultWaitTimeoutMs = 8000;
const leaseCache = new LeaseCache();

/**
 * 用户变更共用独占锁；默认有界等待，避免切团队/改密/禁用等写操作与后台自动续约撞锁直接报 500。
 * 显式传入 waitTimeoutMs（如 0）可覆写；只重试进入临界区前的锁占用，业务回调和 Redis 故障均不重试。
 */
export const withUserLock = async <T>(
  target: string | { userId: string; waitTimeoutMs?: number },
  fn: (context: RedisLeaseContext) => Promise<T>
) => {
  const userId = normalizeEntityId(String(typeof target === 'string' ? target : target.userId));
  const waitTimeoutMs =
    typeof target === 'string'
      ? defaultWaitTimeoutMs
      : (target.waitTimeoutMs ?? defaultWaitTimeoutMs);
  const deadline = Date.now() + Math.max(0, waitTimeoutMs);
  while (true) {
    let entered = false;
    try {
      return await leaseCache.withLease({
        key: `user:${String(userId)}`,
        label: 'user-operation',
        ttlMs: lockTtlMs,
        fn: (context) => {
          entered = true;
          return fn(context);
        }
      });
    } catch (error) {
      const remainingMs = deadline - Date.now();
      if (entered || !(error instanceof RedisLeaseUnavailableError) || remainingMs <= 0)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
    }
  }
};

/** 在团队维度串行化会同时修改团队归属、成员关系或团队资源的操作。 */
export const withTeamLock = async <T>(
  teamId: string,
  fn: (context: RedisLeaseContext) => Promise<T>
) =>
  leaseCache.withLease({
    key: `team:${normalizeEntityId(String(teamId))}`,
    label: 'team-operation',
    ttlMs: lockTtlMs,
    fn: (context) => fn(context)
  });
