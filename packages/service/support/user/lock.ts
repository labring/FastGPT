import { LeaseCache } from '@fastgpt/dal/redis/caches';
import {
  RedisLeaseUnavailableError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches/lease';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiHttpError } from '../../common/http/apiError';

const lockTtlMs = 10 * 60 * 1000;
const defaultWaitTimeoutMs = 8000;
const leaseCache = new LeaseCache();

export type WithTeamLockTarget =
  | string
  | {
      teamId: string;
      /** 进入临界区前等待团队锁的最长毫秒数，默认 0（立即失败，保持既有调用方语义）。 */
      waitTimeoutMs?: number;
      /** 为 true 时，进入临界区前仍无法取得租约则抛出可重试 HTTP 409 冲突而非裸 RedisLeaseUnavailableError。 */
      conflictAsHttp409?: boolean;
    };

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

/**
 * 在团队维度串行化会同时修改团队归属、成员关系或团队资源的操作；
 * 传裸 `teamId` 默认立即抢锁（`waitTimeoutMs = 0`），传对象目标可开启有界等待与 409 业务冲突映射。
 */
export const withTeamLock = async <T>(
  target: WithTeamLockTarget,
  fn: (context: RedisLeaseContext) => Promise<T>
): Promise<T> => {
  const rawTeamId = typeof target === 'string' ? target : target.teamId;
  const normalizedTeamId = normalizeEntityId(String(rawTeamId));
  const waitTimeoutMs = Math.max(0, typeof target === 'string' ? 0 : (target.waitTimeoutMs ?? 0));
  const conflictAsHttp409 = typeof target === 'string' ? false : target.conflictAsHttp409 === true;
  const deadline = Date.now() + waitTimeoutMs;

  while (true) {
    let entered = false;
    try {
      return await leaseCache.withLease({
        key: `team:${normalizedTeamId}`,
        label: 'team-operation',
        ttlMs: lockTtlMs,
        fn: (context) => {
          entered = true;
          return fn(context);
        }
      });
    } catch (error) {
      if (entered || !(error instanceof RedisLeaseUnavailableError)) {
        throw error;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        if (conflictAsHttp409) {
          throw new ApiHttpError(409, i18nT('common:code_error.team_error.operation_in_progress'));
        }
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
    }
  }
};
