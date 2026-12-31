import { EventEmitter } from 'node:events';
import type { RedisOptions } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getConfiguredRedisBullMQRuntime,
  getRedisBullMQRuntime,
  QueueNames,
  RedisBullMQRuntime,
  type RedisBullMQRuntimeOptions
} from '../../redis/bullmq';
import { BullMQWorkerManager } from '../../redis/bullmq/worker-manager';
import { RedisRuntime, type RedisClient } from '../../redis/runtime';

type MockQueueRecord = EventEmitter & {
  readonly name: string;
  readonly options: Record<string, unknown>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  readonly connection: { disconnect: ReturnType<typeof vi.fn> };
};

type MockWorkerRecord = EventEmitter & {
  readonly name: string;
  readonly processor: unknown;
  readonly options: Record<string, unknown>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly pause: ReturnType<typeof vi.fn>;
  readonly resume: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
  readonly connection: { disconnect: ReturnType<typeof vi.fn> };
  readonly blockingConnection: { disconnect: ReturnType<typeof vi.fn> };
};

const bullMQMocks = vi.hoisted(() => ({
  queues: [] as MockQueueRecord[],
  workers: [] as MockWorkerRecord[],
  closeOrder: [] as string[],
  queueConstructorFailures: 0,
  workerConstructorFailures: 0,
  onWorkerClose: undefined as (() => void) | undefined
}));

vi.mock('bullmq', async () => {
  const { EventEmitter } = await import('node:events');

  class MockQueue extends EventEmitter {
    readonly close = vi.fn(async () => {
      bullMQMocks.closeOrder.push(`queue:${this.name}`);
    });
    readonly disconnect = vi.fn(async () => undefined);
    readonly connection = {
      disconnect: vi.fn(async () => undefined)
    };

    constructor(
      readonly name: string,
      readonly options: Record<string, unknown>
    ) {
      super();
      if (bullMQMocks.queueConstructorFailures > 0) {
        bullMQMocks.queueConstructorFailures -= 1;
        throw new Error('queue constructor failed');
      }
      bullMQMocks.queues.push(this);
    }
  }

  class MockWorker extends EventEmitter {
    readonly close = vi.fn(async (force?: boolean) => {
      bullMQMocks.closeOrder.push(`worker:${this.name}:${String(force)}`);
      bullMQMocks.onWorkerClose?.();
      this.emit('closed');
    });
    readonly pause = vi.fn(async (_doNotWaitActive?: boolean) => undefined);
    readonly resume = vi.fn(async () => undefined);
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
      if (bullMQMocks.workerConstructorFailures > 0) {
        bullMQMocks.workerConstructorFailures -= 1;
        throw new Error('worker constructor failed');
      }
      bullMQMocks.workers.push(this);
    }
  }

  return {
    Queue: MockQueue,
    UnrecoverableError: class UnrecoverableError extends Error {},
    Worker: MockWorker
  };
});

const createRedisRuntimeMock = () => {
  const runtime = new RedisRuntime({ redisUrl: 'redis://localhost' });
  const stubClient: Pick<RedisClient, never> = {};
  vi.spyOn(runtime, 'registerBeforeCloseHook').mockReturnValue(vi.fn());
  vi.spyOn(runtime, 'createQueueConnection').mockReturnValue(stubClient as RedisClient);
  vi.spyOn(runtime, 'createWorkerConnection').mockReturnValue(stubClient as RedisClient);
  vi.spyOn(runtime, 'releaseConnection').mockResolvedValue(undefined);
  return runtime;
};

const createBullMQRuntime = (options?: Partial<RedisBullMQRuntimeOptions>) => {
  const redisRuntime = options?.redisRuntime ?? createRedisRuntimeMock();
  const runtime = new RedisBullMQRuntime({
    redisRuntime,
    workerLifecycle: {
      restartOnClose: true,
      resumeOnPause: true
    },
    ...options
  });
  return { redisRuntime, runtime };
};

describe('RedisBullMQRuntime', () => {
  beforeEach(() => {
    bullMQMocks.queues.length = 0;
    bullMQMocks.workers.length = 0;
    bullMQMocks.closeOrder.length = 0;
    bullMQMocks.queueConstructorFailures = 0;
    bullMQMocks.workerConstructorFailures = 0;
    bullMQMocks.onWorkerClose = undefined;
  });

  it('creates and reuses queues and workers by name', () => {
    const { runtime } = createBullMQRuntime();
    const processor = vi.fn();

    const queue = runtime.getQueue('datasetSync', { prefix: 'test' });
    const worker = runtime.getWorker('datasetSync', processor, { concurrency: 2 });

    expect(runtime.getQueue('datasetSync')).toBe(queue);
    expect(runtime.getWorker('datasetSync', processor)).toBe(worker);
    expect(bullMQMocks.queues[0]?.options).toMatchObject({ prefix: 'test' });
    expect(bullMQMocks.workers[0]?.options).toMatchObject({ concurrency: 2 });
  });

  it('releases the Runtime connection when a Queue or Worker constructor fails', async () => {
    const { redisRuntime, runtime } = createBullMQRuntime();
    bullMQMocks.queueConstructorFailures = 1;
    expect(() => runtime.getQueue('queue-failure')).toThrow('queue constructor failed');

    bullMQMocks.workerConstructorFailures = 1;
    expect(() => runtime.getWorker('worker-failure', vi.fn())).toThrow('worker constructor failed');
    await Promise.resolve();

    expect(redisRuntime.releaseConnection).toHaveBeenCalledTimes(2);
  });

  it('registers the Redis hook and closes workers before queues', async () => {
    const { redisRuntime, runtime } = createBullMQRuntime();
    const processor = vi.fn();
    const queue = runtime.getQueue('datasetSync');
    const worker = runtime.getWorker('datasetSync', processor);
    const queueError = vi.fn();
    queue.on('error', queueError);

    expect(redisRuntime.registerBeforeCloseHook).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'bullmq', close: expect.any(Function) })
    );

    const closePromise = runtime.close();
    expect(runtime.close()).toBe(closePromise);
    await closePromise;

    expect(bullMQMocks.closeOrder).toEqual(['worker:datasetSync:true', 'queue:datasetSync']);
    expect(worker.listenerCount('error')).toBe(0);
    expect(queue.listenerCount('error')).toBe(1);
    expect(queue.listeners('error')).toContain(queueError);
    expect(runtime.getState()).toBe('closed');
    expect(() => runtime.getQueue('after-close')).toThrow('BullMQ runtime is closed');
  });

  it('runs the BullMQ before-close hook before Runtime closes its role connections', async () => {
    const clients: Array<RuntimeRedisClient> = [];

    class RuntimeRedisClient extends EventEmitter {
      status: RedisClient['status'] = 'ready';
      readonly options: RedisOptions;
      readonly quit = vi.fn(async () => {
        bullMQMocks.closeOrder.push(`redis:${this.role}`);
        return 'OK' as const;
      });
      readonly disconnect = vi.fn(() => undefined);
      readonly role: string;

      constructor(options: RedisOptions, role: string) {
        super();
        this.options = options;
        this.role = role;
      }
    }

    const redisRuntime = new RedisRuntime({
      redisUrl: 'redis://localhost',
      clientFactory: (options) => {
        const client = new RuntimeRedisClient(options, clients.length === 0 ? 'queue' : 'worker');
        clients.push(client);
        const partialClient: Pick<RedisClient, 'status' | 'options' | 'disconnect'> = client;
        return partialClient as RedisClient;
      }
    });
    const bullMQRuntime = new RedisBullMQRuntime({ redisRuntime });

    bullMQRuntime.getQueue('runtime-order');
    bullMQRuntime.getWorker('runtime-order', vi.fn());

    await redisRuntime.close();

    expect(bullMQMocks.closeOrder).toEqual([
      'worker:runtime-order:true',
      'queue:runtime-order',
      'redis:queue',
      'redis:worker'
    ]);
    expect(bullMQRuntime.getState()).toBe('closed');
    clients.forEach((client) => {
      expect(client.quit).toHaveBeenCalledTimes(1);
    });
  });

  it('publishes the shutdown promise before resource close can re-enter shutdown', async () => {
    const { runtime } = createBullMQRuntime();
    runtime.getWorker('nested-close', vi.fn());
    let nestedClosePromise: Promise<void> | undefined;
    bullMQMocks.onWorkerClose = () => {
      nestedClosePromise = runtime.close();
    };

    const closePromise = runtime.close();
    await closePromise;

    expect(nestedClosePromise).toBe(closePromise);
    expect(bullMQMocks.closeOrder).toEqual(['worker:nested-close:true']);
  });

  it('still closes queues when worker manager shutdown reports an error', async () => {
    const { runtime } = createBullMQRuntime();
    runtime.getQueue('worker-close-error');
    const workerError = new Error('worker manager close failed');
    vi.spyOn(BullMQWorkerManager.prototype, 'close').mockRejectedValueOnce(workerError);

    await expect(runtime.close()).rejects.toBe(workerError);

    expect(bullMQMocks.closeOrder).toEqual(['queue:worker-close-error']);
    expect(runtime.getState()).toBe('closed');
  });

  it('retries an unexpected worker close while the lifecycle policy is enabled', async () => {
    vi.useFakeTimers();
    try {
      const { redisRuntime, runtime } = createBullMQRuntime();
      const worker = runtime.getWorker('restart', vi.fn());
      bullMQMocks.workerConstructorFailures = 1;

      worker.emit('closed');
      await Promise.resolve();
      expect(bullMQMocks.workers).toHaveLength(1);
      expect(worker.listenerCount('closed')).toBe(0);
      expect(() => runtime.getWorker('restart', vi.fn(), { concurrency: 18 })).toThrow(
        'BullMQ worker restart is restarting'
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(bullMQMocks.workers).toHaveLength(2);
      expect(bullMQMocks.workers[1].options.concurrency).toBe(18);
      expect(redisRuntime.releaseConnection).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores business listeners on a restarted worker without retaining adapter listeners', async () => {
    vi.useFakeTimers();
    try {
      const { runtime } = createBullMQRuntime();
      const worker = runtime.getWorker('listener-restart', vi.fn());
      const completed = vi.fn();
      const failed = vi.fn();
      const onceReady = vi.fn();
      worker.on('completed', completed);
      worker.on('failed', failed);
      worker.once('ready', onceReady);

      worker.emit('closed');
      await vi.advanceTimersByTimeAsync(1_000);

      const replacement = bullMQMocks.workers[1];
      expect(worker.listenerCount('closed')).toBe(0);
      expect(replacement.listenerCount('completed')).toBe(1);
      // 1 lifecycle observer listener + 1 restored business listener
      expect(replacement.listenerCount('failed')).toBe(2);
      expect(replacement.listenerCount('ready')).toBe(2);

      replacement.emit('completed', 'completed-job');
      replacement.emit('failed', 'failed-job');
      replacement.emit('ready');

      expect(completed).toHaveBeenCalledWith('completed-job');
      expect(failed).toHaveBeenCalledWith('failed-job');
      expect(onceReady).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restart a worker after shutdown begins', async () => {
    const { runtime } = createBullMQRuntime();
    const worker = runtime.getWorker('shutdown', vi.fn());

    worker.emit('closed');
    await Promise.resolve();
    expect(bullMQMocks.workers).toHaveLength(2);

    const replacement = bullMQMocks.workers[1];
    const closePromise = runtime.close();
    replacement?.emit('closed');
    await closePromise;

    expect(bullMQMocks.workers).toHaveLength(2);
    expect(runtime.getState()).toBe('closed');
  });

  it('resumes a paused worker only while the runtime is running', async () => {
    vi.useFakeTimers();
    try {
      const { runtime } = createBullMQRuntime();
      const worker = runtime.getWorker('paused', vi.fn());
      worker.emit('paused');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.resume).toHaveBeenCalledTimes(1);

      await runtime.close();
      worker.emit('paused');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.resume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds worker and queue close operations', async () => {
    vi.useFakeTimers();
    try {
      const { runtime } = createBullMQRuntime({ closeTimeoutMs: 5_000 });
      runtime.getWorker('timeout', vi.fn());
      runtime.getQueue('timeout');
      const worker = bullMQMocks.workers[0];
      const queue = bullMQMocks.queues[0];
      worker.close.mockImplementationOnce(() => new Promise(() => undefined));
      queue.close.mockRejectedValueOnce(new Error('queue close failed'));

      const closePromise = runtime.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closePromise;

      expect(runtime.getState()).toBe('closed');
      expect(worker.connection.disconnect).toHaveBeenCalledWith(false);
      expect(worker.blockingConnection.disconnect).toHaveBeenCalledWith(false);
      expect(queue.connection.disconnect).toHaveBeenCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes synchronous close errors through the same lifecycle guard', async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    };
    const { runtime } = createBullMQRuntime({ logger });
    runtime.getWorker('sync-close-failure', vi.fn());
    const worker = bullMQMocks.workers[0];
    const closeError = new Error('worker close failed synchronously');
    worker.close.mockImplementationOnce(() => {
      throw closeError;
    });

    await runtime.close();

    expect(logger.warn).toHaveBeenCalledWith('BullMQ worker close failed', {
      name: 'sync-close-failure',
      error: closeError
    });
    expect(runtime.getState()).toBe('closed');
  });

  it('pauses and drains workflow workers without disturbing non-workflow workers until close()', async () => {
    vi.useFakeTimers();
    try {
      const { runtime } = createBullMQRuntime();
      const processor = vi.fn();

      runtime.getQueue(QueueNames.workflowAsync);
      runtime.getQueue(QueueNames.datasetSync);
      runtime.getWorker(QueueNames.workflowAsync, processor);
      runtime.getWorker(QueueNames.workflowRealtime, processor);
      runtime.getWorker(QueueNames.datasetSync, processor);

      const [workflowAsyncWorker, workflowRealtimeWorker, datasetSyncWorker] = bullMQMocks.workers;

      await expect(runtime.pauseWorkflowWorkers()).resolves.toBe(2);
      expect(workflowAsyncWorker.pause).toHaveBeenCalledWith(true);
      expect(workflowRealtimeWorker.pause).toHaveBeenCalledWith(true);
      expect(datasetSyncWorker.pause).not.toHaveBeenCalled();

      workflowAsyncWorker.emit('paused');
      datasetSyncWorker.emit('paused');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(workflowAsyncWorker.resume).not.toHaveBeenCalled();
      expect(datasetSyncWorker.resume).toHaveBeenCalledTimes(1);

      await expect(runtime.drainWorkflowWorkers({ timeoutMs: 2_000 })).resolves.toEqual({
        drainedCount: 2,
        timedOut: false
      });

      expect(bullMQMocks.closeOrder).toEqual([
        `worker:${QueueNames.workflowAsync}:false`,
        `worker:${QueueNames.workflowRealtime}:false`
      ]);
      expect(datasetSyncWorker.close).not.toHaveBeenCalled();
      expect(runtime.getState()).toBe('running');

      await runtime.close();

      expect(bullMQMocks.closeOrder).toEqual([
        `worker:${QueueNames.workflowAsync}:false`,
        `worker:${QueueNames.workflowRealtime}:false`,
        `worker:${QueueNames.datasetSync}:true`,
        `queue:${QueueNames.workflowAsync}`,
        `queue:${QueueNames.datasetSync}`
      ]);
      expect(runtime.getState()).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns safe empty results for workflow pause and drain once runtime is closed', async () => {
    const { runtime } = createBullMQRuntime();
    runtime.getWorker(QueueNames.workflowAsync, vi.fn());

    await runtime.close();

    await expect(runtime.pauseWorkflowWorkers()).resolves.toBe(0);
    await expect(runtime.drainWorkflowWorkers({ timeoutMs: 1_000 })).resolves.toEqual({
      drainedCount: 0,
      timedOut: false
    });
  });

  it('forwards failed, stalled, worker error, unexpected close, and restart failure events to observer with fail-open isolation', async () => {
    vi.useFakeTimers();
    try {
      const observer = {
        onJobFailed: vi.fn(() => {
          throw new Error('observer boom');
        }),
        onJobStalled: vi.fn(),
        onWorkerError: vi.fn(),
        onWorkerClosed: vi.fn(),
        onWorkerRestartFailed: vi.fn()
      };
      const { runtime } = createBullMQRuntime({ observer });
      runtime.getWorker('collectionUpdate', vi.fn());
      const worker = bullMQMocks.workers[0]!;

      const job = { id: 'job-1', name: 'updateCollection', data: { collectionId: 'c1' } };
      const jobErr = new Error('mongo timeout');
      // 同步抛错的 observer 不得破坏 worker 事件分发
      expect(() => worker.emit('failed', job, jobErr)).not.toThrow();
      expect(observer.onJobFailed).toHaveBeenCalledWith({
        queueName: 'collectionUpdate',
        job,
        error: jobErr
      });

      worker.emit('stalled', 'job-2');
      expect(observer.onJobStalled).toHaveBeenCalledWith({
        queueName: 'collectionUpdate',
        jobId: 'job-2'
      });

      const workerErr = new Error('redis reset');
      worker.emit('error', workerErr);
      expect(observer.onWorkerError).toHaveBeenCalledWith({
        queueName: 'collectionUpdate',
        error: workerErr
      });

      // 运行中意外断开触发 onWorkerClosed(willRestart: true) 以及重建失败的 onWorkerRestartFailed
      bullMQMocks.workerConstructorFailures = 1;
      worker.emit('closed');
      await Promise.resolve();
      expect(observer.onWorkerClosed).toHaveBeenCalledWith({
        queueName: 'collectionUpdate',
        willRestart: true
      });
      expect(observer.onWorkerRestartFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          queueName: 'collectionUpdate'
        })
      );

      await vi.advanceTimersByTimeAsync(1_000);
      expect(bullMQMocks.workers).toHaveLength(2);

      // 优雅停机关闭不触发意外断连告警
      observer.onWorkerClosed.mockClear();
      await runtime.close();
      expect(observer.onWorkerClosed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getRedisBullMQRuntime', () => {
  it('reuses a process runtime and replaces it after close', async () => {
    const redisRuntime = createRedisRuntimeMock();
    const options = { redisRuntime };
    const runtime = getRedisBullMQRuntime(options);

    expect(getConfiguredRedisBullMQRuntime()).toBe(runtime);
    expect(getRedisBullMQRuntime(options)).toBe(runtime);

    await runtime.close();
    const replacement = getRedisBullMQRuntime(options);
    expect(replacement).not.toBe(runtime);
    await replacement.close();
  });

  it('rejects binding a second Redis Runtime while the current one is open', () => {
    const redisRuntime = createRedisRuntimeMock();
    const otherRedisRuntime = createRedisRuntimeMock();
    const runtime = getRedisBullMQRuntime({ redisRuntime });

    expect(() => getRedisBullMQRuntime({ redisRuntime: otherRedisRuntime })).toThrow(
      'BullMQ runtime is already bound to a different Redis runtime'
    );
    void runtime.close();
  });
});
