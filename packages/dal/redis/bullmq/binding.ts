import { getRedisRuntime } from '../runtime';
import { getConfiguredRedisBullMQRuntime, getRedisBullMQRuntime } from './context';
import type { QueueNames } from './names';
import { defaultRemoveOnFail } from './options';
import type {
  BullMQRuntimeObserver,
  Processor,
  Queue,
  QueueOptions,
  Worker,
  WorkerOptions
} from './types';

const defaultWorkerOpts: Omit<WorkerOptions, 'connection'> = {
  removeOnComplete: {
    count: 0 // Delete jobs immediately on completion
  },
  // 与 options.ts 保持单一事实源：默认保留最新 10,000 条失败任务，仅需释放固定 jobId 的队列显式覆盖。
  removeOnFail: defaultRemoveOnFail,
  // BullMQ Worker important settings
  lockDuration: 30_000, // 30s, default for BullMQ.
  stalledInterval: 30000, // Check for stalled jobs every 30s
  maxStalledCount: 3 // Move job to failed after 3 stalls
};

/**
 * DAL BullMQ Runtime 的业务绑定。
 *
 * 这个类只放默认 Worker 配置，不缓存 Runtime。Runtime 本身由 DAL 通过进程级 context
 * 复用；这样 Redis Runtime 关闭后重新配置时，binding 不会继续持有旧实例。
 */
export class BullMQBinding {
  private observer: BullMQRuntimeObserver | undefined;

  private getRuntime() {
    const redisRuntime = getRedisRuntime();
    const runtime = getRedisBullMQRuntime({
      redisRuntime,
      logger: redisRuntime.getLogger(),
      workerLifecycle: {
        restartOnClose: true,
        resumeOnPause: true
      },
      ...(this.observer ? { observer: this.observer } : {})
    });
    if (this.observer) {
      runtime.setObserver(this.observer);
    }
    return runtime;
  }

  /** 注册或清理进程级 BullMQ 异常观测回调（启动前后均可调用，跨 Runtime 重建自动继承）。 */
  setObserver(observer: BullMQRuntimeObserver | undefined) {
    this.observer = observer;
    getConfiguredRedisBullMQRuntime()?.setObserver(observer);
  }

  /** 返回当前绑定的通用日志 port，业务合同只依赖这个最小能力。 */
  getLogger() {
    return this.getRuntime().getLogger();
  }

  /** 获取或创建业务队列；连接和 Queue 生命周期由 DAL 管理。 */
  getQueue<DataType, ReturnType = void>(
    name: QueueNames,
    opts?: Omit<QueueOptions, 'connection'>
  ): Queue<DataType, ReturnType> {
    return this.getRuntime().getQueue<DataType, ReturnType>(name, opts);
  }

  /** 获取或创建业务 Worker；默认项和生命周期均由 DAL 管理。 */
  getWorker<DataType, ReturnType = void>(
    name: QueueNames,
    processor: Processor<DataType, ReturnType>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<DataType, ReturnType> {
    return this.getRuntime().getWorker<DataType, ReturnType>(name, processor, {
      ...defaultWorkerOpts,
      ...opts
    });
  }
}

/** 进程级 BullMQ 绑定。 */
export const bullMQ = new BullMQBinding();
