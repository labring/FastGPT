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

/** 观察器实际读取的 BullMQ 任务最小子集（真实 `Job` 结构可直传，单测夹具无需强转）。 */
export type BullMQObservedJob = {
  id?: string;
  name?: string;
  data?: unknown;
  attemptsMade?: number;
  stalledCounter?: number;
  processedOn?: number;
  finishedOn?: number;
  failedReason?: string;
  opts?: {
    attempts?: number;
    removeOnFail?: boolean | number | { count?: number; age?: number };
  };
};

/**
 * BullMQ Runtime 的可选异常观测端口（DAL 仅定义最小回调契约，不依赖上层业务或数据库仓储）。
 * 回调由上层实现非阻塞与去重，DAL 内部额外做 try/catch fail-open 隔离。
 */
export type BullMQRuntimeObserver = {
  onJobFailed?: (event: { queueName: string; job?: BullMQObservedJob; error: Error }) => void;
  onJobStalled?: (event: { queueName: string; jobId: string }) => void;
  onWorkerError?: (event: { queueName: string; error: Error }) => void;
  onWorkerClosed?: (event: { queueName: string; willRestart: boolean }) => void;
  onWorkerRestartFailed?: (event: { queueName: string; error: Error }) => void;
};

export type RedisBullMQRuntimeOptions = {
  redisRuntime: RedisRuntime;
  logger?: RedisRuntimeLogger;
  closeTimeoutMs?: number;
  workerLifecycle?: BullMQWorkerLifecycleOptions;
  hookName?: string;
  observer?: BullMQRuntimeObserver;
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
