import { Worker, type Processor, type WorkerOptions } from 'bullmq';
import type { RedisRuntime } from '../runtime/connection';
import type { RedisRuntimeLogger } from '../types';
import { closeWithTimeout, forceDisconnect, getDisconnectableConnection } from './close';
import { delay } from './constants';
import { BullMQLifecycleListeners } from './listeners';
import { isWorkflowQueueName } from './names';
import { DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS } from './options';
import type {
  BullMQEventListener,
  BullMQRuntimeObserver,
  BullMQRuntimeState,
  BullMQWorkerLifecycleOptions,
  DrainWorkflowWorkersOptions,
  DrainWorkflowWorkersResult,
  Job,
  WorkerListenerSnapshot
} from './types';

/** 在给定预算内等待目标 Promise 结束；定时器自动 unref 并在结束时清理，避免阻塞进程退出。 */
const waitForPromiseWithin = async (
  promise: Promise<unknown>,
  timeoutMs: number
): Promise<boolean> => {
  const normalizedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), normalizedTimeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

/** 管理 Worker 的创建、异常恢复、业务 listener 迁移和有序关闭。 */
export class BullMQWorkerManager {
  private readonly workers = new Map<string, Worker>();
  /** 每个 worker 最近一次的可热更新选项；自动重建必须沿用它，否则并发会退回首次创建值。 */
  private readonly workerOpts = new Map<string, Omit<WorkerOptions, 'connection'>>();
  private readonly restartingWorkers = new Set<string>();
  private readonly pausedWorkflowWorkers = new WeakSet<Worker>();
  private readonly listeners = new BullMQLifecycleListeners();
  private readonly lifecycle: Required<BullMQWorkerLifecycleOptions>;
  private observer: BullMQRuntimeObserver | undefined;
  private workflowWorkersDraining = false;
  private workflowDrainPromise: Promise<DrainWorkflowWorkersResult> | undefined;

  constructor(
    private readonly options: {
      redisRuntime: RedisRuntime;
      logger: RedisRuntimeLogger;
      closeTimeoutMs: number;
      workerLifecycle: Required<BullMQWorkerLifecycleOptions>;
      getState: () => BullMQRuntimeState;
      observer?: BullMQRuntimeObserver;
    }
  ) {
    this.lifecycle = options.workerLifecycle;
    this.observer = options.observer;
  }

  /** 注册或替换异常观测回调（fail-open，不影响既有业务监听器与 Worker 生命周期）。 */
  setObserver(observer: BullMQRuntimeObserver | undefined) {
    this.observer = observer;
  }

  private notifyObserver(invoke: (observer: BullMQRuntimeObserver) => void) {
    const observer = this.observer;
    if (!observer) return;
    try {
      invoke(observer);
    } catch (error) {
      this.options.logger.warn('BullMQ runtime observer callback failed', { error });
    }
  }

  getWorker<DataType, ReturnType = void>(
    name: string,
    processor: Processor<DataType, ReturnType>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<DataType, ReturnType> {
    if (this.isWorkflowWorkerBlocked(name)) {
      throw new Error(`BullMQ workflow worker ${name} is draining`);
    }

    const existing = this.workers.get(name);
    if (existing) {
      /**
       * 缓存命中时 opts 会被忽略，但并发是允许运行时调整的（BullMQ 提供公开 setter）。
       * 不在这里同步的话，registry 声明 applyMode: reload 的字段（评测 / 微信渠道并发）
       * 只有重启进程才生效，后台改完看起来「保存成功但不生效」。
       * 注意：BullMQ Worker 在已跑满旧并发槽位时，内部主循环挂起在 `asyncFifoQueue.fetch()`
       * 等待任一在途任务结束；提高 `existing.concurrency` 后无需重启，但需等至少一个在途任务完成
       * 释放一次循环后才会按新并发拉满后续任务，这是单 Worker 实例的固有行为边界。
       * 只处理显式传入 concurrency 的调用方，其它 worker 参数仍以首次创建为准。
       */
      if (opts?.concurrency !== undefined) {
        if (existing.concurrency !== opts.concurrency) {
          existing.concurrency = opts.concurrency;
        }
        this.workerOpts.set(name, {
          ...this.workerOpts.get(name),
          concurrency: opts.concurrency
        });
      }
      return existing as Worker<DataType, ReturnType>;
    }
    if (this.restartingWorkers.has(name)) {
      // 重启窗口内收到热更新并发变更时先记录最新 workerOpts，待重建完成后直接按新并发恢复。
      if (opts?.concurrency !== undefined) {
        this.workerOpts.set(name, {
          ...this.workerOpts.get(name),
          concurrency: opts.concurrency
        });
      }
      throw new Error(`BullMQ worker ${name} is restarting`);
    }

    this.workerOpts.set(name, { ...opts });
    const worker = this.createWorker({ name, processor, opts });
    this.workers.set(name, worker);
    return worker;
  }

  /**
   * 停止拉取新的工作流任务，并禁止工作流 Worker 自动 resume / restart / 重建。
   * 仅作用于工作流双车道队列，完全不触碰其他业务队列 Worker。
   */
  async pauseWorkflowWorkers(): Promise<number> {
    // 同步先置位，避免 worker.pause(true) 触发的 paused/closed 事件引发自动恢复或重建。
    this.workflowWorkersDraining = true;

    const activeWorkflowWorkers = Array.from(this.workers.entries()).filter(([name]) =>
      isWorkflowQueueName(name)
    );
    if (activeWorkflowWorkers.length === 0) {
      return 0;
    }

    await this.pauseWorkerEntries(activeWorkflowWorkers);
    return activeWorkflowWorkers.length;
  }

  /**
   * 优雅排空全部活跃工作流 Worker：先暂停拉新再调用 `worker.close(false)` 等待在途任务落库，
   * 超过预算后触发 `onTimeout` 并在宽限期结束后对仍未退出的连接执行强制断开。
   * 幂等复用进行中的排空 Promise，且完全不触碰非工作流 Worker。
   */
  drainWorkflowWorkers(options: DrainWorkflowWorkersOptions): Promise<DrainWorkflowWorkersResult> {
    if (this.workflowDrainPromise) {
      return this.workflowDrainPromise;
    }

    // 同步先置位并摘除工作流 Worker，确保并发的 getWorker / close() 不会新建或以 close(true) 抢占工作流 Worker。
    this.workflowWorkersDraining = true;

    for (const name of Array.from(this.restartingWorkers)) {
      if (isWorkflowQueueName(name)) {
        this.restartingWorkers.delete(name);
      }
    }

    const activeWorkflowWorkers: Array<[string, Worker]> = [];
    for (const [name, worker] of Array.from(this.workers.entries())) {
      if (!isWorkflowQueueName(name)) {
        continue;
      }
      this.workers.delete(name);
      activeWorkflowWorkers.push([name, worker]);
    }

    this.workflowDrainPromise = (async (): Promise<DrainWorkflowWorkersResult> => {
      if (activeWorkflowWorkers.length === 0) {
        return { drainedCount: 0, timedOut: false };
      }

      // 1. 先暂停工作流 Worker 拉新，防止停机窗口继续抢单。
      await this.pauseWorkerEntries(activeWorkflowWorkers);

      const drainedCount = activeWorkflowWorkers.length;
      const pendingWorkers = new Map<string, Worker>(activeWorkflowWorkers);
      const forceDisconnected = new Set<string>();

      // 2. 对每个工作流 Worker 调用 close(false) 等待在途任务完成；单个异常直接记录告警并强制断连。
      const closeAll = Promise.all(
        activeWorkflowWorkers.map(async ([name, worker]) => {
          try {
            await worker.close(false);
          } catch (error) {
            // 若宽限超时已主动强制断开连接，吸收由断连引起的后续 close 报错避免重复告警与二次断连。
            if (!forceDisconnected.has(name)) {
              this.options.logger.warn('BullMQ workflow worker close failed', { name, error });
              forceDisconnected.add(name);
              this.forceDisconnectWorker({ name, worker });
            }
          } finally {
            pendingWorkers.delete(name);
            this.listeners.removeWorkerLifecycleListeners(worker);
          }
        })
      );

      // 3. 在排空预算内等待所有在途工作流自然收尾。
      const finishedWithinBudget = await waitForPromiseWithin(closeAll, options.timeoutMs);
      if (finishedWithinBudget || pendingWorkers.size === 0) {
        return { drainedCount, timedOut: false };
      }

      // 4. 排空预算到期仍有在途任务：通知上层发送 shutdown 停止信号，并给予收尾落库宽限期。
      this.options.logger.warn('BullMQ workflow worker drain timed out', {
        timeoutMs: options.timeoutMs,
        pendingWorkers: Array.from(pendingWorkers.keys())
      });
      if (options.onTimeout) {
        try {
          await options.onTimeout();
        } catch (error) {
          this.options.logger.error('BullMQ workflow worker drain onTimeout callback failed', {
            error
          });
        }
      }

      const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS;
      if (pendingWorkers.size > 0 && shutdownGraceMs > 0) {
        await waitForPromiseWithin(closeAll, shutdownGraceMs);
      }

      // 5. 宽限期后仍挂死的 Worker 强制断开底层连接并清理生命周期监听器，避免阻断进程退出。
      if (pendingWorkers.size > 0) {
        for (const [name, worker] of pendingWorkers.entries()) {
          this.options.logger.warn('BullMQ workflow worker force disconnect after grace timeout', {
            name,
            shutdownGraceMs
          });
          forceDisconnected.add(name);
          this.forceDisconnectWorker({ name, worker });
          this.listeners.removeWorkerLifecycleListeners(worker);
        }
        pendingWorkers.clear();
      }

      return { drainedCount, timedOut: true };
    })();

    return this.workflowDrainPromise;
  }

  async close() {
    const activeWorkers = Array.from(this.workers.entries());
    this.workers.clear();
    this.restartingWorkers.clear();
    await Promise.all(activeWorkers.map(([name, worker]) => this.closeWorker({ name, worker })));
  }

  private isWorkflowWorkerBlocked(name: string): boolean {
    return this.workflowWorkersDraining && isWorkflowQueueName(name);
  }

  private async pauseWorkerEntries(entries: ReadonlyArray<[string, Worker]>) {
    await Promise.all(
      entries.map(async ([name, worker]) => {
        if (this.pausedWorkflowWorkers.has(worker)) {
          return;
        }
        try {
          await worker.pause(true);
          this.pausedWorkflowWorkers.add(worker);
        } catch (error) {
          this.options.logger.warn('BullMQ workflow worker pause failed', { name, error });
        }
      })
    );
  }

  private createWorker<DataType, ReturnType>({
    name,
    processor,
    opts,
    listeners
  }: {
    name: string;
    processor: Processor<DataType, ReturnType>;
    opts?: Omit<WorkerOptions, 'connection'>;
    listeners?: readonly WorkerListenerSnapshot[];
  }): Worker<DataType, ReturnType> {
    const connection = this.options.redisRuntime.createWorkerConnection();
    try {
      const worker = new Worker<DataType, ReturnType>(name, processor, {
        ...opts,
        connection
      });
      const lifecycleHandlers = new Set<BullMQEventListener>();

      const readyHandler: BullMQEventListener = () => {
        this.options.logger.info('BullMQ worker ready', { name });
      };
      const errorHandler: BullMQEventListener = (error) => {
        this.options.logger.error('BullMQ worker error', { name, error });
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        this.notifyObserver((obs) =>
          obs.onWorkerError?.({ queueName: name, error: normalizedError })
        );
      };
      const failedHandler: BullMQEventListener = (job: Job | undefined, error: unknown) => {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        this.notifyObserver((obs) =>
          obs.onJobFailed?.({ queueName: name, job, error: normalizedError })
        );
      };
      const stalledHandler: BullMQEventListener = (jobId: unknown) => {
        this.notifyObserver((obs) =>
          obs.onJobStalled?.({ queueName: name, jobId: String(jobId ?? '') })
        );
      };
      const closedHandler: BullMQEventListener = () => {
        if (this.workers.get(name) !== worker) return;

        this.workers.delete(name);
        const isUnexpectedClose =
          this.options.getState() === 'running' && !this.isWorkflowWorkerBlocked(name);
        const shouldRestart = isUnexpectedClose && this.lifecycle.restartOnClose;
        const businessListeners = shouldRestart
          ? this.listeners.captureWorkerBusinessListeners(worker, lifecycleHandlers)
          : undefined;
        this.listeners.removeWorkerLifecycleListeners(worker);

        if (isUnexpectedClose) {
          this.notifyObserver((obs) =>
            obs.onWorkerClosed?.({ queueName: name, willRestart: shouldRestart })
          );
        }

        if (!shouldRestart) return;

        this.restartingWorkers.add(name);
        this.options.logger.warn('BullMQ worker closed, attempting restart', { name });
        void this.restartWorker({ name, processor, opts, listeners: businessListeners }).finally(
          () => {
            this.restartingWorkers.delete(name);
          }
        );
      };
      const pausedHandler: BullMQEventListener = () => {
        if (
          this.options.getState() !== 'running' ||
          !this.lifecycle.resumeOnPause ||
          this.workers.get(name) !== worker ||
          this.isWorkflowWorkerBlocked(name)
        ) {
          return;
        }

        this.options.logger.warn('BullMQ worker paused', { name });
        void delay(this.lifecycle.restartDelayMs)
          .then(() => {
            if (
              this.options.getState() === 'running' &&
              this.workers.get(name) === worker &&
              !this.isWorkflowWorkerBlocked(name)
            ) {
              return worker.resume();
            }
            return undefined;
          })
          .catch((error) => {
            this.options.logger.warn('BullMQ worker resume failed', { name, error });
          });
      };

      lifecycleHandlers.add(readyHandler);
      lifecycleHandlers.add(errorHandler);
      lifecycleHandlers.add(failedHandler);
      lifecycleHandlers.add(stalledHandler);
      lifecycleHandlers.add(closedHandler);
      lifecycleHandlers.add(pausedHandler);
      this.listeners.registerWorkerLifecycleHandlers(worker, lifecycleHandlers);
      worker.on('ready', readyHandler);
      worker.on('error', errorHandler);
      worker.on('failed', failedHandler);
      worker.on('stalled', stalledHandler);
      worker.on('closed', closedHandler);
      worker.on('paused', pausedHandler);
      this.listeners.restoreWorkerBusinessListeners(worker, listeners);

      return worker;
    } catch (error) {
      this.releaseConnection(connection);
      throw error;
    }
  }

  private async restartWorker<DataType, ReturnType>({
    name,
    processor,
    opts,
    listeners
  }: {
    name: string;
    processor: Processor<DataType, ReturnType>;
    opts?: Omit<WorkerOptions, 'connection'>;
    listeners?: readonly WorkerListenerSnapshot[];
  }) {
    while (this.options.getState() === 'running' && !this.isWorkflowWorkerBlocked(name)) {
      try {
        // 重建使用最近一次记录的热更新选项（closedHandler 的闭包只持有首次创建值）
        const latestOpts = this.workerOpts.get(name) ?? opts;
        const worker = this.createWorker({ name, processor, opts: latestOpts, listeners });
        if (this.options.getState() !== 'running' || this.isWorkflowWorkerBlocked(name)) {
          await this.closeWorker({ name, worker });
          return;
        }

        this.workers.set(name, worker);
        this.options.logger.info('BullMQ worker restarted successfully', { name });
        return;
      } catch (error) {
        this.options.logger.error('BullMQ worker restart failed, will retry', { name, error });
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        this.notifyObserver((obs) =>
          obs.onWorkerRestartFailed?.({ queueName: name, error: normalizedError })
        );
        if (this.options.getState() !== 'running' || this.isWorkflowWorkerBlocked(name)) {
          return;
        }
        await delay(this.lifecycle.restartDelayMs);
      }
    }
  }

  private releaseConnection(connection: ReturnType<RedisRuntime['createWorkerConnection']>) {
    void this.options.redisRuntime.releaseConnection(connection).catch((error) => {
      this.options.logger.warn(
        'Failed to release Redis connection after BullMQ worker creation error',
        { error }
      );
    });
  }

  private forceDisconnectWorker({ name, worker }: { name: string; worker: Worker }) {
    const workerConnection = getDisconnectableConnection(worker, 'connection');
    forceDisconnect({
      name,
      resource: 'worker connection',
      disconnect: workerConnection
        ? () => workerConnection.disconnect(false)
        : () => worker.disconnect(),
      logger: this.options.logger
    });

    const blockingConnection = getDisconnectableConnection(worker, 'blockingConnection');
    if (blockingConnection) {
      forceDisconnect({
        name,
        resource: 'worker blocking connection',
        disconnect: () => blockingConnection.disconnect(false),
        logger: this.options.logger
      });
    }
  }

  private async closeWorker({ name, worker }: { name: string; worker: Worker }) {
    await closeWithTimeout({
      operation: () => worker.close(true),
      resource: `BullMQ worker ${name}`,
      timeoutMs: this.options.closeTimeoutMs
    }).catch((error) => {
      this.options.logger.warn('BullMQ worker close failed', { name, error });
      this.forceDisconnectWorker({ name, worker });
    });

    this.listeners.removeWorkerLifecycleListeners(worker);
  }
}
