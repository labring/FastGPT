import type { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueNames } from '../../redis/bullmq/names';
import type { BullMQRuntimeState } from '../../redis/bullmq/types';
import { BullMQWorkerManager } from '../../redis/bullmq/worker-manager';
import { RedisRuntime, type RedisClient } from '../../redis/runtime';

type MockWorkerRecord = EventEmitter & {
  readonly name: string;
  readonly processor: unknown;
  readonly options: Record<string, unknown>;
  concurrency: number;
  readonly pause: ReturnType<typeof vi.fn>;
  readonly resume: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  readonly connection: { disconnect: ReturnType<typeof vi.fn> };
  readonly blockingConnection: { disconnect: ReturnType<typeof vi.fn> };
};

const workerMocks = vi.hoisted(() => ({
  workers: [] as MockWorkerRecord[]
}));

vi.mock('bullmq', async () => {
  const { EventEmitter } = await import('node:events');

  class MockWorker extends EventEmitter {
    concurrency: number;
    readonly pause = vi.fn(async (_doNotWaitActive?: boolean) => undefined);
    readonly resume = vi.fn(async () => undefined);
    readonly close = vi.fn(async (_force?: boolean) => {
      this.emit('closed');
    });
    readonly disconnect = vi.fn(async () => undefined);
    readonly connection = {
      disconnect: vi.fn(async () => undefined)
    };
    readonly blockingConnection = {
      disconnect: vi.fn(async () => undefined)
    };

    constructor(
      readonly name: string,
      readonly processor: unknown,
      readonly options: Record<string, unknown>
    ) {
      super();
      this.concurrency = typeof options.concurrency === 'number' ? options.concurrency : 1;
      workerMocks.workers.push(this);
    }
  }

  return {
    Worker: MockWorker
  };
});

/** 只验证缓存命中时的并发同步，不创建真实 Worker，因此不依赖 Redis。 */
const createManager = (state: string = 'running') =>
  new BullMQWorkerManager({
    redisRuntime: {} as any,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
    closeTimeoutMs: 1_000,
    workerLifecycle: {} as any,
    getState: () => state as any
  });

const createLifecycleManager = (state: BullMQRuntimeState = 'running') => {
  const redisRuntime = new RedisRuntime({ redisUrl: 'redis://localhost' });
  const stubClient: Pick<RedisClient, never> = {};
  vi.spyOn(redisRuntime, 'createWorkerConnection').mockReturnValue(stubClient as RedisClient);
  vi.spyOn(redisRuntime, 'releaseConnection').mockResolvedValue(undefined);

  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };

  const manager = new BullMQWorkerManager({
    redisRuntime,
    logger,
    closeTimeoutMs: 1_000,
    workerLifecycle: {
      restartOnClose: true,
      resumeOnPause: true,
      restartDelayMs: 1_000
    },
    getState: () => state
  });

  return { manager, logger, redisRuntime };
};

const createWorkerStub = (concurrency: number) => ({ concurrency }) as any;

const createDeferred = () => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  workerMocks.workers.length = 0;
});

describe('BullMQWorkerManager.getWorker', () => {
  it('applies a new concurrency to the cached worker instead of ignoring opts', () => {
    const manager = createManager();
    const worker = createWorkerStub(3);
    (manager as any).workers.set('evaluation', worker);

    const returned = manager.getWorker('evaluation', (async () => undefined) as any, {
      concurrency: 9
    });

    // 必须复用原实例：重建会打断在途任务，而并发本身支持原地调整
    expect(returned).toBe(worker);
    expect(worker.concurrency).toBe(9);
  });

  it('preserves creation-only options while hot-updating concurrency', () => {
    const manager = createManager();
    const worker = createWorkerStub(3);
    (manager as any).workers.set('wechatPoll', worker);
    (manager as any).workerOpts.set('wechatPoll', {
      concurrency: 3,
      lockDuration: 120_000,
      stalledInterval: 60_000,
      removeOnFail: { count: 10_000 }
    });

    manager.getWorker('wechatPoll', (async () => undefined) as any, { concurrency: 9 });

    expect(worker.concurrency).toBe(9);
    expect((manager as any).workerOpts.get('wechatPoll')).toEqual({
      concurrency: 9,
      lockDuration: 120_000,
      stalledInterval: 60_000,
      removeOnFail: { count: 10_000 }
    });
  });

  it('leaves the cached concurrency untouched when the caller does not pass one', () => {
    const manager = createManager();
    const worker = createWorkerStub(3);
    (manager as any).workers.set('evaluation', worker);

    const returned = manager.getWorker('evaluation', (async () => undefined) as any);

    expect(returned).toBe(worker);
    expect(worker.concurrency).toBe(3);
  });
});

describe('BullMQWorkerManager.restartWorker', () => {
  it('restarts with the latest hot-updatable options instead of the creation-time opts', async () => {
    const manager = createManager();
    const worker = createWorkerStub(3);
    (manager as any).workers.set('evaluation', worker);
    // 首次并发 3，配置重载后热更新为 9
    manager.getWorker('evaluation', (async () => undefined) as any, { concurrency: 9 });

    const restartCreate = vi.fn(() => createWorkerStub(9));
    (manager as any).createWorker = restartCreate;

    // closedHandler 闭包里仍持有首次创建的 opts（concurrency: 3），重建必须改用最新值
    await (manager as any).restartWorker({
      name: 'evaluation',
      processor: (async () => undefined) as any,
      opts: { concurrency: 3 }
    });

    expect(restartCreate).toHaveBeenCalledWith(
      expect.objectContaining({ opts: expect.objectContaining({ concurrency: 9 }) })
    );
  });
});

describe('BullMQWorkerManager workflow pause and drain', () => {
  it('pauses workflow workers with pause(true), blocks auto resume/restart/getWorker, and leaves non-workflow workers untouched', async () => {
    vi.useFakeTimers();
    try {
      const { manager } = createLifecycleManager();
      const processor = vi.fn(async () => undefined);

      manager.getWorker(QueueNames.workflowAsync, processor);
      manager.getWorker(QueueNames.workflowRealtime, processor);
      manager.getWorker(QueueNames.datasetSync, processor);

      const [workflowAsyncWorker, workflowRealtimeWorker, datasetSyncWorker] = workerMocks.workers;
      expect(workflowAsyncWorker).toBeDefined();
      expect(workflowRealtimeWorker).toBeDefined();
      expect(datasetSyncWorker).toBeDefined();

      await expect(manager.pauseWorkflowWorkers()).resolves.toBe(2);

      expect(workflowAsyncWorker.pause).toHaveBeenCalledWith(true);
      expect(workflowRealtimeWorker.pause).toHaveBeenCalledWith(true);
      expect(datasetSyncWorker.pause).not.toHaveBeenCalled();

      // 工作流 Worker 触发 paused 不自动 resume；非工作流 Worker 仍按原策略自动 resume。
      workflowAsyncWorker.emit('paused');
      datasetSyncWorker.emit('paused');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(workflowAsyncWorker.resume).not.toHaveBeenCalled();
      expect(datasetSyncWorker.resume).toHaveBeenCalledTimes(1);

      // 工作流 Worker 触发 closed 不自动重建；非工作流 Worker 仍按原策略自动重建。
      workflowRealtimeWorker.emit('closed');
      datasetSyncWorker.emit('closed');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        workerMocks.workers.filter((w) => w.name === QueueNames.workflowRealtime)
      ).toHaveLength(1);
      expect(workerMocks.workers.filter((w) => w.name === QueueNames.datasetSync)).toHaveLength(2);

      // draining 期间禁止再次通过 getWorker 获取/新建工作流 Worker；非工作流 Worker 不受影响。
      expect(() => manager.getWorker(QueueNames.workflowAsync, processor)).toThrow(
        `BullMQ workflow worker ${QueueNames.workflowAsync} is draining`
      );
      expect(() => manager.getWorker(QueueNames.workflowRealtime, processor)).toThrow(
        `BullMQ workflow worker ${QueueNames.workflowRealtime} is draining`
      );
      expect(() => manager.getWorker(QueueNames.evaluation, processor)).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates individual pause failures and tolerates worker stubs without pause()', async () => {
    const { manager, logger } = createLifecycleManager();
    const processor = vi.fn(async () => undefined);

    manager.getWorker(QueueNames.workflowAsync, processor);
    manager.getWorker(QueueNames.workflowRealtime, processor);
    const [workflowAsyncWorker, workflowRealtimeWorker] = workerMocks.workers;

    const pauseError = new Error('redis pause failed');
    workflowAsyncWorker.pause.mockRejectedValueOnce(pauseError);

    await expect(manager.pauseWorkflowWorkers()).resolves.toBe(2);
    expect(logger.warn).toHaveBeenCalledWith('BullMQ workflow worker pause failed', {
      name: QueueNames.workflowAsync,
      error: pauseError
    });
    expect(workflowRealtimeWorker.pause).toHaveBeenCalledWith(true);

    // 无 pause 方法的最小桩不应抛错。
    const stubManager = createManager();
    (stubManager as any).workers.set(QueueNames.workflowAsync, createWorkerStub(2));
    await expect(stubManager.pauseWorkflowWorkers()).resolves.toBe(1);
  });

  it('drains workflow workers cleanly with close(false) within budget, reuses in-flight promise, and leaves non-workflow workers for close(true)', async () => {
    const { manager } = createLifecycleManager();
    const processor = vi.fn(async () => undefined);
    const callOrder: string[] = [];

    const workflowAsync = manager.getWorker(QueueNames.workflowAsync, processor);
    const workflowRealtime = manager.getWorker(QueueNames.workflowRealtime, processor);
    const datasetSync = manager.getWorker(QueueNames.datasetSync, processor);

    const [workflowAsyncWorker, workflowRealtimeWorker, datasetSyncWorker] = workerMocks.workers;
    const completedListener = vi.fn();
    workflowAsync.on('completed', completedListener);

    workflowAsyncWorker.pause.mockImplementationOnce(async () => {
      callOrder.push('pause:workflowAsync');
    });
    workflowRealtimeWorker.pause.mockImplementationOnce(async () => {
      callOrder.push('pause:workflowRealtime');
    });
    workflowAsyncWorker.close.mockImplementationOnce(async (force?: boolean) => {
      callOrder.push(`close:workflowAsync:${String(force)}`);
    });
    workflowRealtimeWorker.close.mockImplementationOnce(async (force?: boolean) => {
      callOrder.push(`close:workflowRealtime:${String(force)}`);
    });

    const onTimeout = vi.fn();
    const drainPromise1 = manager.drainWorkflowWorkers({ timeoutMs: 2_000, onTimeout });
    const drainPromise2 = manager.drainWorkflowWorkers({ timeoutMs: 2_000, onTimeout });
    expect(drainPromise2).toBe(drainPromise1);

    await expect(drainPromise1).resolves.toEqual({ drainedCount: 2, timedOut: false });
    expect(onTimeout).not.toHaveBeenCalled();
    expect(callOrder.slice(0, 2)).toEqual(['pause:workflowAsync', 'pause:workflowRealtime']);
    expect(callOrder.slice(2)).toEqual([
      'close:workflowAsync:false',
      'close:workflowRealtime:false'
    ]);

    // 生命周期 listener 已清理，业务 listener 保持不动。
    expect(workflowAsync.listenerCount('error')).toBe(0);
    expect(workflowAsync.listenerCount('closed')).toBe(0);
    expect(workflowAsync.listenerCount('paused')).toBe(0);
    expect(workflowAsync.listenerCount('completed')).toBe(1);
    expect(workflowRealtime.listenerCount('error')).toBe(0);

    // 非工作流 Worker 未被触碰，在后续 close() 时继续走 close(true) 原语义。
    expect(datasetSyncWorker.pause).not.toHaveBeenCalled();
    expect(datasetSyncWorker.close).not.toHaveBeenCalled();

    await manager.close();
    expect(datasetSyncWorker.close).toHaveBeenCalledWith(true);
    expect(workflowAsyncWorker.close).toHaveBeenCalledTimes(1);
    expect(workflowRealtimeWorker.close).toHaveBeenCalledTimes(1);
    expect(datasetSync.listenerCount('error')).toBe(0);
  });

  it('returns zero drainedCount when no active workflow workers exist', async () => {
    const { manager } = createLifecycleManager();
    const processor = vi.fn(async () => undefined);
    manager.getWorker(QueueNames.datasetSync, processor);
    const [datasetSyncWorker] = workerMocks.workers;
    const onTimeout = vi.fn();

    await expect(manager.drainWorkflowWorkers({ timeoutMs: 1_000, onTimeout })).resolves.toEqual({
      drainedCount: 0,
      timedOut: false
    });
    expect(onTimeout).not.toHaveBeenCalled();
    expect(datasetSyncWorker.pause).not.toHaveBeenCalled();
    expect(datasetSyncWorker.close).not.toHaveBeenCalled();
    expect(() => manager.getWorker(QueueNames.workflowAsync, processor)).toThrow(
      `BullMQ workflow worker ${QueueNames.workflowAsync} is draining`
    );
  });

  it('invokes onTimeout when drain budget expires and converges cleanly within shutdownGraceMs without force-disconnecting', async () => {
    vi.useFakeTimers();
    try {
      const { manager, logger } = createLifecycleManager();
      const processor = vi.fn(async () => undefined);
      const deferredClose = createDeferred();

      const worker = manager.getWorker(QueueNames.workflowAsync, processor);
      const [workflowAsyncWorker] = workerMocks.workers;
      workflowAsyncWorker.close.mockImplementationOnce(() => deferredClose.promise);

      const onTimeout = vi.fn(() => {
        setTimeout(() => {
          deferredClose.resolve();
        }, 200);
      });

      const drainPromise = manager.drainWorkflowWorkers({
        timeoutMs: 1_000,
        shutdownGraceMs: 500,
        onTimeout
      });

      await vi.advanceTimersByTimeAsync(999);
      expect(onTimeout).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('BullMQ workflow worker drain timed out', {
        timeoutMs: 1_000,
        pendingWorkers: [QueueNames.workflowAsync]
      });

      await vi.advanceTimersByTimeAsync(200);
      await expect(drainPromise).resolves.toEqual({ drainedCount: 1, timedOut: true });
      expect(workflowAsyncWorker.connection.disconnect).not.toHaveBeenCalled();
      expect(workflowAsyncWorker.blockingConnection.disconnect).not.toHaveBeenCalled();
      expect(worker.listenerCount('error')).toBe(0);
      expect(worker.listenerCount('closed')).toBe(0);
      expect(worker.listenerCount('paused')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('force-disconnects connection and blockingConnection after shutdownGraceMs even when onTimeout fails', async () => {
    vi.useFakeTimers();
    try {
      const { manager, logger } = createLifecycleManager();
      const processor = vi.fn(async () => undefined);

      const worker = manager.getWorker(QueueNames.workflowAsync, processor);
      const [workflowAsyncWorker] = workerMocks.workers;
      workflowAsyncWorker.close.mockImplementationOnce(() => new Promise(() => undefined));

      const callbackError = new Error('shutdown abort hook failed');
      const onTimeout = vi.fn(async () => {
        throw callbackError;
      });

      const drainPromise = manager.drainWorkflowWorkers({
        timeoutMs: 1_000,
        shutdownGraceMs: 500,
        onTimeout
      });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'BullMQ workflow worker drain onTimeout callback failed',
        { error: callbackError }
      );
      expect(workflowAsyncWorker.connection.disconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(499);
      expect(workflowAsyncWorker.connection.disconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await expect(drainPromise).resolves.toEqual({ drainedCount: 1, timedOut: true });
      expect(workflowAsyncWorker.connection.disconnect).toHaveBeenCalledWith(false);
      expect(workflowAsyncWorker.blockingConnection.disconnect).toHaveBeenCalledWith(false);
      expect(worker.listenerCount('error')).toBe(0);
      expect(worker.listenerCount('closed')).toBe(0);
      expect(worker.listenerCount('paused')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches individual worker close(false) errors and force-disconnects only the failing worker', async () => {
    const { manager, logger } = createLifecycleManager();
    const processor = vi.fn(async () => undefined);

    manager.getWorker(QueueNames.workflowAsync, processor);
    manager.getWorker(QueueNames.workflowRealtime, processor);
    const [workflowAsyncWorker, workflowRealtimeWorker] = workerMocks.workers;

    const closeError = new Error('workflow async close error');
    workflowAsyncWorker.close.mockRejectedValueOnce(closeError);

    await expect(manager.drainWorkflowWorkers({ timeoutMs: 2_000 })).resolves.toEqual({
      drainedCount: 2,
      timedOut: false
    });
    expect(logger.warn).toHaveBeenCalledWith('BullMQ workflow worker close failed', {
      name: QueueNames.workflowAsync,
      error: closeError
    });
    expect(workflowAsyncWorker.connection.disconnect).toHaveBeenCalledWith(false);
    expect(workflowAsyncWorker.blockingConnection.disconnect).toHaveBeenCalledWith(false);
    expect(workflowRealtimeWorker.connection.disconnect).not.toHaveBeenCalled();
    expect(workflowRealtimeWorker.blockingConnection.disconnect).not.toHaveBeenCalled();
  });
});
