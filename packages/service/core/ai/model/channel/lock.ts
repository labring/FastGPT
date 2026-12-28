import {
  isRedisLeaseError,
  LeaseCache,
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches/lease';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import { getLogger, LogCategories } from '../../../../common/logger';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);
const channelWriteLease = new LeaseCache();

const CHANNEL_WRITE_LOCK_TTL_MS = 30_000;
const CHANNEL_WRITE_LOCK_WAIT_TIMEOUT_MS = 15_000;

type ChannelWriteLockParams<T> = {
  channelId: number;
  channelType: ChannelType;
  tmbId: string;
  ttlMs?: number;
  waitTimeoutMs?: number;
  fn: (context: RedisLeaseContext) => Promise<T>;
};

const isOwnLeaseLostError = (error: unknown, signal: AbortSignal, key: string) =>
  error === signal.reason ||
  (error instanceof RedisLeaseLostError &&
    (error.message.endsWith(`: lock:concurrency:${key}`) || error.message.endsWith(`: ${key}`)));

const runChannelLease = async <T>({
  key,
  label,
  ttlMs = CHANNEL_WRITE_LOCK_TTL_MS,
  waitTimeoutMs = CHANNEL_WRITE_LOCK_WAIT_TIMEOUT_MS,
  logMeta,
  fn
}: {
  key: string;
  label: string;
  ttlMs?: number;
  waitTimeoutMs?: number;
  logMeta: Record<string, unknown>;
  fn: (context: RedisLeaseContext) => Promise<T>;
}): Promise<T> => {
  let fnError: unknown;
  let hasFnError = false;
  try {
    return await channelWriteLease.withConcurrency({
      key,
      label,
      concurrency: 1,
      ttlMs,
      waitTimeoutMs,
      fn: async (context) => {
        try {
          return await fn(context);
        } catch (error) {
          // 仅本锁的 RedisLeaseLostError（如 assertValid 触发）走下方本锁错误归一化；
          // 内层业务或嵌套其他锁抛出的错误（含无关 RedisLeaseUnavailableError / 其他键的 RedisLeaseLostError）原样透传，绝不误改写为 channelWriteBusy。
          if (!isOwnLeaseLostError(error, context.signal, key)) {
            fnError = error;
            hasFnError = true;
          }
          throw error;
        }
      }
    });
  } catch (error) {
    if (hasFnError && error === fnError) throw error;
    if (!isRedisLeaseError(error)) throw error;

    // 避免把内部 Redis 锁键和成员 ID 透传给前端；Redis 故障保留 500 与服务不可用码，并发争用归一为 409。
    if (error instanceof RedisLeaseAcquireError) {
      logger.error('Failed to acquire channel write lock', {
        ...logMeta,
        error
      });
      throw new ServerConfigError(ModelErrEnum.serviceUnavailable, undefined, { cause: error });
    }
    logger.warn('Channel write lock contention or lease lost', {
      ...logMeta,
      error
    });
    throw new UserError(ModelErrEnum.channelWriteBusy, undefined, { cause: error });
  }
};

/**
 * 串行化同一渠道的「读取 → 计算 patch → 全量回写」短临界区。
 *
 * AI Proxy 的 PUT 渠道接口对 models / model_mapping / configs 是整字段覆写，
 * 导入、手动绑定、改名同步、删模型清理和编辑渠道必须共用同一把排队锁，
 * 避免并发写入静默覆盖或在短暂重叠时 fail-fast 留下未绑定模型。
 */
export const withChannelWriteLock = async <T>({
  channelId,
  channelType,
  tmbId,
  ttlMs = CHANNEL_WRITE_LOCK_TTL_MS,
  waitTimeoutMs = CHANNEL_WRITE_LOCK_WAIT_TIMEOUT_MS,
  fn
}: ChannelWriteLockParams<T>): Promise<T> => {
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  const channelOwner = channelType === 'team' ? `team:${normalizedTmbId}` : 'system';
  return runChannelLease({
    key: `model-channel-write:${channelOwner}:${channelId}`,
    label: 'model-channel-write',
    ttlMs,
    waitTimeoutMs,
    logMeta: { channelId, channelType, tmbId: normalizedTmbId },
    fn
  });
};

/**
 * 串行化同一成员的新建渠道临界区（配额计数 → 重名校验 → 创建），
 * 防止并发创建穿透 `maxChannelsPerMember` 上限或产生同名渠道。
 */
export const withMemberChannelCreateLock = async <T>({
  tmbId,
  ttlMs = CHANNEL_WRITE_LOCK_TTL_MS,
  waitTimeoutMs = CHANNEL_WRITE_LOCK_WAIT_TIMEOUT_MS,
  fn
}: {
  tmbId: string;
  ttlMs?: number;
  waitTimeoutMs?: number;
  fn: (context: RedisLeaseContext) => Promise<T>;
}): Promise<T> => {
  const normalizedTmbId = normalizeEntityId(String(tmbId));
  return runChannelLease({
    key: `model-channel-create:team:${normalizedTmbId}`,
    label: 'model-channel-create',
    ttlMs,
    waitTimeoutMs,
    logMeta: { channelType: 'team', tmbId: normalizedTmbId },
    fn
  });
};
