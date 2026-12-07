import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/dal/redis/bullmq');

const bullMQMocks = vi.hoisted(() => {
  const queue = { id: 'queue' };
  const worker = { id: 'worker' };
  const redisRuntime = {
    id: 'redis-runtime',
    getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
  };
  const runtime = {
    getQueue: vi.fn(() => queue),
    getWorker: vi.fn(() => worker),
    getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
  };

  return {
    queue,
    worker,
    redisRuntime,
    runtime,
    getRedisBullMQRuntime: vi.fn(() => runtime)
  };
});

vi.mock('@fastgpt/dal/redis/bullmq/context', () => ({
  getRedisBullMQRuntime: bullMQMocks.getRedisBullMQRuntime
}));

vi.mock('@fastgpt/dal/redis/runtime', () => ({
  getRedisRuntime: () => bullMQMocks.redisRuntime
}));

describe('DAL BullMQ binding', () => {
  let bullMQ: typeof import('@fastgpt/dal/redis/bullmq');

  beforeEach(async () => {
    vi.resetModules();
    bullMQMocks.runtime.getQueue.mockClear();
    bullMQMocks.runtime.getWorker.mockClear();
    bullMQMocks.getRedisBullMQRuntime.mockClear();
    bullMQ = await import('@fastgpt/dal/redis/bullmq');
  });

  it('delegates queue creation to the DAL BullMQ Runtime', () => {
    const queue = bullMQ.bullMQ.getQueue(bullMQ.QueueNames.datasetDelete, { prefix: 'test' });

    expect(queue).toBe(bullMQMocks.queue);
    expect(bullMQMocks.getRedisBullMQRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        redisRuntime: bullMQMocks.redisRuntime,
        workerLifecycle: {
          restartOnClose: true,
          resumeOnPause: true
        }
      })
    );
    expect(bullMQMocks.runtime.getQueue).toHaveBeenCalledWith('datasetDelete', {
      prefix: 'test'
    });
  });

  it('applies worker defaults and allows queue-specific overrides', () => {
    const processor = vi.fn();
    bullMQ.bullMQ.getWorker(bullMQ.QueueNames.datasetSync, processor, { concurrency: 2 });

    expect(bullMQMocks.runtime.getWorker).toHaveBeenCalledWith(
      'datasetSync',
      processor,
      expect.objectContaining({
        concurrency: 2,
        lockDuration: 30_000,
        stalledInterval: 30000,
        maxStalledCount: 3,
        removeOnComplete: { count: 0 },
        removeOnFail: { count: 10000 }
      })
    );

    bullMQ.bullMQ.getWorker(bullMQ.QueueNames.wechatPoll, processor, { lockDuration: 120_000 });
    expect(bullMQMocks.runtime.getWorker).toHaveBeenLastCalledWith(
      'wechatPoll',
      processor,
      expect.objectContaining({ lockDuration: 120_000 })
    );
  });
});
