import type {
  ConnectionOptions,
  Job,
  JobSchedulerJson,
  Processor,
  Queue,
  QueueOptions,
  Worker,
  WorkerOptions
} from 'bullmq';
import type { RedisRuntime } from '../runtime/connection';
import type { RedisRuntimeLogger } from '../types';

export type BullMQRuntimeState = 'running' | 'shutting-down' | 'closed';

/** BullMQ worker 在 Redis 连接异常关闭时的可选恢复策略。 */
export type BullMQWorkerLifecycleOptions = {
  restartOnClose?: boolean;
  resumeOnPause?: boolean;
  restartDelayMs?: number;
};

export type RedisBullMQRuntimeOptions = {
  redisRuntime: RedisRuntime;
  logger?: RedisRuntimeLogger;
  closeTimeoutMs?: number;
  workerLifecycle?: BullMQWorkerLifecycleOptions;
  hookName?: string;
};

export type BullMQDisconnectable = {
  disconnect: (wait?: boolean) => Promise<void> | void;
};

export type BullMQEventListener = (...args: any[]) => unknown;

export type WorkerListenerSnapshot = {
  eventName: string | symbol;
  listener: BullMQEventListener;
  once: boolean;
};

/** 优雅排空工作流 Worker 的预算、超时中止钩子与收尾宽限配置。 */
export type DrainWorkflowWorkersOptions = {
  timeoutMs: number;
  onTimeout?: () => Promise<void> | void;
  shutdownGraceMs?: number;
};

/** 工作流 Worker 优雅排空执行结果。 */
export type DrainWorkflowWorkersResult = {
  drainedCount: number;
  timedOut: boolean;
};

export type {
  ConnectionOptions,
  Job,
  JobSchedulerJson,
  Processor,
  Queue,
  QueueOptions,
  Worker,
  WorkerOptions
};
