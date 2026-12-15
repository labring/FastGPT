import {
  LeaseCache,
  RedisLeaseUnavailableError,
  successMarkerCache
} from '@fastgpt/dal/redis/caches';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.SYSTEM);
const lease = new LeaseCache();
const delayMs = 10 * 60 * 1000;
type RecoveryTask = (assertValid: () => void) => Promise<unknown>;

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
