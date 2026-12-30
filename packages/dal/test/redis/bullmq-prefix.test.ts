import { describe, expect, it, vi } from 'vitest';
import { RedisRuntime, type RedisClient } from '../../redis/runtime';
import { getBullMQPrefix } from '../../redis/bullmq/options';

const { queueCtorMock, workerCtorMock } = vi.hoisted(() => ({
  queueCtorMock: vi.fn(),
  workerCtorMock: vi.fn()
}));

vi.mock('bullmq', async () => {
  const { EventEmitter } = await import('node:events');
  class MockQueue extends EventEmitter {
    constructor(name: string, opts: Record<string, unknown>) {
      super();
      queueCtorMock(name, opts);
    }
    async close() {}
  }
  class MockWorker extends EventEmitter {
    concurrency = 1;
    constructor(name: string, _processor: unknown, opts: Record<string, unknown>) {
      super();
      workerCtorMock(name, opts);
    }
    async close() {}
    async pause() {}
    async resume() {}
  }
  return { Queue: MockQueue, Worker: MockWorker };
});

import { BullMQQueueManager } from '../../redis/bullmq/queue-manager';
import { BullMQWorkerManager } from '../../redis/bullmq/worker-manager';

const createRuntimeMock = () => {
  const runtime = new RedisRuntime({ redisUrl: 'redis://localhost' });
  const stubClient: Pick<RedisClient, never> = {};
  vi.spyOn(runtime, 'createQueueConnection').mockReturnValue(stubClient as RedisClient);
  vi.spyOn(runtime, 'createWorkerConnection').mockReturnValue(stubClient as RedisClient);
  return runtime;
};

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe('BullMQ optional queue prefix', () => {
  it('normalizes BULLMQ_QUEUE_PREFIX values', () => {
    expect(getBullMQPrefix(undefined)).toBeUndefined();
    expect(getBullMQPrefix('   ')).toBeUndefined();
    expect(getBullMQPrefix(' bull_local ')).toBe('bull_local');
  });

  it('passes configured prefix to both Queue and Worker and honors explicit override', async () => {
    queueCtorMock.mockClear();
    workerCtorMock.mockClear();
    const queueManager = new BullMQQueueManager({
      redisRuntime: createRuntimeMock(),
      logger: silentLogger,
      closeTimeoutMs: 1000,
      queuePrefix: 'bull_local_e2e_test'
    });
    const workerManager = new BullMQWorkerManager({
      redisRuntime: createRuntimeMock(),
      logger: silentLogger,
      closeTimeoutMs: 1000,
      workerLifecycle: { restartOnClose: false, resumeOnPause: false, restartDelayMs: 100 },
      getState: () => 'running',
      queuePrefix: 'bull_local_e2e_test'
    });
    try {
      queueManager.getQueue('workflowRealtime');
      workerManager.getWorker('workflowRealtime', async () => null);

      expect(queueCtorMock).toHaveBeenCalledWith(
        'workflowRealtime',
        expect.objectContaining({ prefix: 'bull_local_e2e_test' })
      );
      expect(workerCtorMock).toHaveBeenCalledWith(
        'workflowRealtime',
        expect.objectContaining({ prefix: 'bull_local_e2e_test' })
      );

      queueManager.getQueue('explicitQueue', { prefix: 'custom_explicit' });
      expect(queueCtorMock).toHaveBeenLastCalledWith(
        'explicitQueue',
        expect.objectContaining({ prefix: 'custom_explicit' })
      );
    } finally {
      await queueManager.close();
      await workerManager.close();
    }
  });

  it('omits prefix option when queuePrefix is undefined so BullMQ keeps default bull prefix', async () => {
    queueCtorMock.mockClear();
    const queueManager = new BullMQQueueManager({
      redisRuntime: createRuntimeMock(),
      logger: silentLogger,
      closeTimeoutMs: 1000
    });
    try {
      expect(queueManager.getQueue('workflowRealtime')).toBeTruthy();
      const lastOpts = queueCtorMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect('prefix' in lastOpts).toBe(false);
    } finally {
      await queueManager.close();
    }
  });
});
