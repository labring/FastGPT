import {
  LeaseCache,
  RedisLeaseUnavailableError,
  successMarkerCache
} from '@fastgpt/dal/redis/caches';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.SYSTEM);
const lease = new LeaseCache();
const delayMs = 10 * 60 * 1000;

/** 批量补建任务应在每次投递前调用 assertValid，租约失效时让异常向上传播。 */
type RecoveryTask = (assertValid: () => void) => Promise<unknown>;

/** 单条失败留到下一轮；租约异常在投递外抛出，立即停止读取后续记录。 */
export async function recoverJobs<T extends string | { _id: string }>({
  rows,
  assertValid,
  enqueue
}: {
  rows: AsyncIterable<T>;
  assertValid: () => void;
  enqueue: (row: T) => Promise<unknown>;
}) {
  for await (const row of rows) {
    assertValid();
    try {
      await enqueue(row);
    } catch (error) {
      // 内层在多次异步读取后也会复核租约，失租时不得继续下一个对象。
      assertValid();
      logger.error('MQ recovery failed for record', {
        id: typeof row === 'string' ? row : row._id,
        error
      });
    }
  }
}

/** 按服务隔离补建轮次。启动时检查一次，所有任务依次完成后再等待 10 分钟。 */
export const startMqRecovery = ({
  scope,
  tasks
}: {
  scope: 'app' | 'admin';
  tasks: Record<string, RecoveryTask>;
}) => {
  const entries = Object.entries(tasks);
  if (!entries.length) return;
  const cooldown = { scope: 'mq-recovery', segments: [scope] };

  const run = async () => {
    try {
      await lease.withLease({
        key: `mq-recovery:${scope}`,
        label: `${scope}-mq-recovery`,
        ttlMs: 60_000,
        fn: async ({ assertValid }) => {
          // 租约防止并发执行，完成标记避免其他实例在等待期间提前开始下一轮。
          if (await successMarkerCache.has(cooldown)) return;
          for (const [task, recover] of entries) {
            assertValid();
            try {
              await recover(assertValid);
            } catch (error) {
              logger.error('MQ recovery task failed', { scope, task, error });
            }
          }
          // 冷却标记只表示本轮扫描已结束。失败项仍由下一轮按业务状态重新检查。
          assertValid();
          await successMarkerCache.mark({ params: cooldown, ttlMs: delayMs });
        }
      });
    } catch (error) {
      if (!(error instanceof RedisLeaseUnavailableError)) {
        logger.error('MQ recovery failed', { scope, error });
      }
    } finally {
      setTimeout(run, delayMs).unref();
    }
  };

  void run();
};
