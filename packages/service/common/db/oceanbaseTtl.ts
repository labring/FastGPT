import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import {
  createOceanBaseTtlScheduler,
  runOceanBaseTtlCleanup,
  type OceanBaseTtlLockOptions,
  type OceanBaseTtlScheduler
} from '@fastgpt/dal/db/oceanbase/ttl/runner';
import type {
  OceanBaseTtlPolicy,
  OceanBaseTtlRegistry,
  OceanBaseTtlRunDefaults,
  OceanBaseTtlRunReport
} from '@fastgpt/dal/db/oceanbase/ttl/types';
import { getConfiguredDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbLogger } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../logger';
import { setCron } from '../system/cron';
import { isProcessDraining, registerBeforeDalShutdownHook } from './dalRuntime';

export const DEFAULT_OCEANBASE_TTL_CRON = '*/5 * * * *';

export type RunCoreOceanBaseTtlCleanupOptions = OceanBaseTtlLockOptions & {
  policies?: readonly OceanBaseTtlPolicy[] | OceanBaseTtlRegistry;
  runtime?: DbRuntime;
  logger?: DbLogger;
  defaults?: OceanBaseTtlRunDefaults;
  now?: Date;
};

export type StartCoreOceanBaseTtlCronOptions = Omit<RunCoreOceanBaseTtlCleanupOptions, 'signal'> & {
  cronExpression?: string;
  onError?: (error: unknown) => void;
};

export type CoreOceanBaseTtlCronHandle = {
  task: ReturnType<typeof setCron>;
  trigger: OceanBaseTtlScheduler['trigger'];
  stop: () => void;
  isRunning: OceanBaseTtlScheduler['isRunning'];
};

/**
 * 执行开源主仓（`core`）的 OceanBase 声明式 TTL 分批清理。
 *
 * - 当当前 `DbRuntime` 非 `oceanbase`（如默认 `mongo`）时零开销安全返回 `undefined`；
 * - 处于 `packages/service/common/db/` 授权内核桥接边界，隔离上层 `projects/app` 直接导入 `@fastgpt/dal/db/oceanbase/*`。
 */
export const runCoreOceanBaseTtlCleanup = async (
  options: RunCoreOceanBaseTtlCleanupOptions = {}
): Promise<OceanBaseTtlRunReport | undefined> => {
  const runtime = options.runtime ?? getConfiguredDbRuntime();
  if (runtime === undefined || runtime.dialect !== 'oceanbase') {
    return undefined;
  }

  const logger = options.logger ?? getLogger(LogCategories.INFRA.OCEANBASE);
  return runOceanBaseTtlCleanup({
    ...options,
    scope: 'core',
    policies: options.policies ?? coreOceanBaseTtlRegistry,
    runtime,
    logger
  });
};

/**
 * 注册主应用 OceanBase TTL 后台定时分批清理任务（默认每 5 分钟触发，带进程内防重入与分布式 Lease 防重）。
 *
 * - Mongo 模式或空注册表下每次触发均为零 I/O 短路；
 * - 返回的 `stop()` 同时停止 cron 调度并中止当前在途批次。
 */
export const startCoreOceanBaseTtlCron = ({
  cronExpression = DEFAULT_OCEANBASE_TTL_CRON,
  logger: explicitLogger,
  policies,
  ...options
}: StartCoreOceanBaseTtlCronOptions = {}): CoreOceanBaseTtlCronHandle => {
  const logger = explicitLogger ?? getLogger(LogCategories.INFRA.OCEANBASE);
  const scheduler = createOceanBaseTtlScheduler({
    ...options,
    scope: 'core',
    policies: policies ?? coreOceanBaseTtlRegistry,
    logger,
    shouldSkip: isProcessDraining
  });

  const task = setCron({
    time: cronExpression,
    cb: () => {
      void scheduler.trigger();
    }
  });

  // 永久停用或替换任务时必须调用 destroy()，确保 node-cron 从全局任务 Map 移除句柄及其回调。
  const stopAndDestroyTask = (): Promise<void> | undefined => {
    try {
      void Promise.resolve(task?.stop?.()).catch(() => undefined);
    } catch {
      // 清理阶段隔离 stop 异常，确保 destroy 与 scheduler.stop() 继续执行。
    }
    if (typeof task?.destroy !== 'function') {
      return undefined;
    }
    try {
      return Promise.resolve(task.destroy()).catch(() => undefined);
    } catch {
      return undefined;
    }
  };

  const unregisterBeforeShutdown = registerBeforeDalShutdownHook(async () => {
    scheduler.stop();
    const destroyPromise = stopAndDestroyTask();
    await Promise.all([scheduler.waitForIdle(), destroyPromise]);
  });

  return {
    task,
    trigger: scheduler.trigger,
    isRunning: scheduler.isRunning,
    stop: () => {
      unregisterBeforeShutdown();
      scheduler.stop();
      void stopAndDestroyTask();
    }
  };
};
