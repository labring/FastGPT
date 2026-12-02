import { Worker, type Processor, type WorkerOptions } from 'bullmq';
import type { RedisRuntime } from '../runtime/connection';
import type { RedisRuntimeLogger } from '../types';
import { closeWithTimeout, forceDisconnect } from './close';
import { delay } from './constants';
import { BullMQLifecycleListeners } from './listeners';
import type {
  BullMQDisconnectable,
  BullMQEventListener,
  BullMQRuntimeState,
  BullMQWorkerLifecycleOptions,
  WorkerListenerSnapshot
} from './types';

const isBullMQDisconnectable = (value: unknown): value is BullMQDisconnectable =>
  typeof value === 'object' &&
  value !== null &&
  'disconnect' in value &&
  typeof value.disconnect === 'function';

const getDisconnectableConnection = (
  target: object,
  key: 'connection' | 'blockingConnection'
): BullMQDisconnectable | undefined => {
  const conn: unknown = Reflect.get(target, key);
  return isBullMQDisconnectable(conn) ? conn : undefined;
};

/** 管理 Worker 的创建、异常恢复、业务 listener 迁移和有序关闭。 */
export class BullMQWorkerManager {
  private readonly workers = new Map<string, Worker>();
  /** 每个 worker 最近一次的可热更新选项；自动重建必须沿用它，否则并发会退回首次创建值。 */
  private readonly workerOpts = new Map<string, Omit<WorkerOptions, 'connection'>>();
  private readonly restartingWorkers = new Set<string>();
  private readonly listeners = new BullMQLifecycleListeners();
  private readonly lifecycle: Required<BullMQWorkerLifecycleOptions>;

  constructor(
    private readonly options: {
      redisRuntime: RedisRuntime;
      logger: RedisRuntimeLogger;
      closeTimeoutMs: number;
      workerLifecycle: Required<BullMQWorkerLifecycleOptions>;
      getState: () => BullMQRuntimeState;
    }
  ) {
    this.lifecycle = options.workerLifecycle;
  }

  getWorker<DataType, ReturnType = void>(
    name: string,
    processor: Processor<DataType, ReturnType>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<DataType, ReturnType> {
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

  async close() {
    const activeWorkers = Array.from(this.workers.entries());
    this.workers.clear();
    this.restartingWorkers.clear();
    await Promise.all(activeWorkers.map(([name, worker]) => this.closeWorker({ name, worker })));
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
      };
      const closedHandler: BullMQEventListener = () => {
        if (this.workers.get(name) !== worker) return;

        this.workers.delete(name);
        const shouldRestart =
          this.options.getState() === 'running' && this.lifecycle.restartOnClose;
        const businessListeners = shouldRestart
          ? this.listeners.captureWorkerBusinessListeners(worker, lifecycleHandlers)
          : undefined;
        this.listeners.removeWorkerLifecycleListeners(worker);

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
          this.workers.get(name) !== worker
        ) {
          return;
        }

        this.options.logger.warn('BullMQ worker paused', { name });
        void delay(this.lifecycle.restartDelayMs)
          .then(() => {
            if (this.options.getState() === 'running' && this.workers.get(name) === worker) {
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
      lifecycleHandlers.add(closedHandler);
      lifecycleHandlers.add(pausedHandler);
      this.listeners.registerWorkerLifecycleHandlers(worker, lifecycleHandlers);
      worker.on('ready', readyHandler);
      worker.on('error', errorHandler);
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
    while (this.options.getState() === 'running') {
      try {
        // 重建使用最近一次记录的热更新选项（closedHandler 的闭包只持有首次创建值）
        const latestOpts = this.workerOpts.get(name) ?? opts;
        const worker = this.createWorker({ name, processor, opts: latestOpts, listeners });
        if (this.options.getState() !== 'running') {
          await this.closeWorker({ name, worker });
          return;
        }

        this.workers.set(name, worker);
        this.options.logger.info('BullMQ worker restarted successfully', { name });
        return;
      } catch (error) {
        this.options.logger.error('BullMQ worker restart failed, will retry', { name, error });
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

  private async closeWorker({ name, worker }: { name: string; worker: Worker }) {
    await closeWithTimeout({
      operation: () => worker.close(true),
      resource: `BullMQ worker ${name}`,
      timeoutMs: this.options.closeTimeoutMs
    }).catch((error) => {
      this.options.logger.warn('BullMQ worker close failed', { name, error });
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
    });

    this.listeners.removeWorkerLifecycleListeners(worker);
  }
}
