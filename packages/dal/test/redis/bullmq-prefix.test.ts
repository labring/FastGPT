import Redis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../../redis/types';
import { RedisRuntime } from '../../redis/runtime/connection';
import { getBullMQPrefix } from '../../redis/bullmq/options';
import { RedisBullMQRuntime } from '../../redis/bullmq/runtime';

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

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

/** 惰性连接的真实 ioredis 客户端：满足连接契约，测试结束统一断开。 */
const createdClients: Redis[] = [];
const createLazyClient = (): RedisClient => {
  const client = new Redis({ lazyConnect: true });
  createdClients.push(client);
  return client;
};

/** 走生产入口 RedisBullMQRuntime：队列前缀由运行时统一解析后传给管理器。 */
const createBullMQRuntime = () => {
  const redisRuntime = new RedisRuntime({ redisUrl: 'redis://localhost' });
  vi.spyOn(redisRuntime, 'createQueueConnection').mockImplementation(createLazyClient);
  vi.spyOn(redisRuntime, 'createWorkerConnection').mockImplementation(createLazyClient);
  vi.spyOn(redisRuntime, 'releaseConnection').mockResolvedValue(undefined);

  return new RedisBullMQRuntime({
    redisRuntime,
    logger: silentLogger,
    closeTimeoutMs: 1000
  });
};

describe('BullMQ optional queue prefix', () => {
  afterEach(async () => {
    // 恢复宿主环境变量：用例内的缺省/空白/有效值不能影响其他用例。
    vi.unstubAllEnvs();
    await Promise.all(createdClients.splice(0).map((client) => client.disconnect()));
  });

  it('normalizes BULLMQ_QUEUE_PREFIX values', () => {
    vi.stubEnv('BULLMQ_QUEUE_PREFIX', undefined);
    expect(getBullMQPrefix()).toBeUndefined();

    vi.stubEnv('BULLMQ_QUEUE_PREFIX', '   ');
    expect(getBullMQPrefix()).toBeUndefined();

    vi.stubEnv('BULLMQ_QUEUE_PREFIX', ' bull_local ');
    expect(getBullMQPrefix()).toBe('bull_local');
  });

  it('passes the configured prefix to both Queue and Worker and honors explicit override', async () => {
    vi.stubEnv('BULLMQ_QUEUE_PREFIX', 'bull_local_e2e_test');
    queueCtorMock.mockClear();
    workerCtorMock.mockClear();

    const bullMQRuntime = createBullMQRuntime();
    try {
      bullMQRuntime.getQueue('workflowRealtime');
      bullMQRuntime.getWorker('workflowRealtime', async () => null);

      expect(queueCtorMock).toHaveBeenCalledWith(
        'workflowRealtime',
        expect.objectContaining({ prefix: 'bull_local_e2e_test' })
      );
      expect(workerCtorMock).toHaveBeenCalledWith(
        'workflowRealtime',
        expect.objectContaining({ prefix: 'bull_local_e2e_test' })
      );

      bullMQRuntime.getQueue('explicitQueue', { prefix: 'custom_explicit' });
      expect(queueCtorMock).toHaveBeenLastCalledWith(
        'explicitQueue',
        expect.objectContaining({ prefix: 'custom_explicit' })
      );
    } finally {
      await bullMQRuntime.close();
    }
  });

  it('omits the prefix option when the environment variable is unset so BullMQ keeps the default bull prefix', async () => {
    vi.stubEnv('BULLMQ_QUEUE_PREFIX', undefined);
    queueCtorMock.mockClear();

    const bullMQRuntime = createBullMQRuntime();
    try {
      expect(bullMQRuntime.getQueue('workflowRealtime')).toBeTruthy();
      const lastOpts = queueCtorMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect('prefix' in lastOpts).toBe(false);
    } finally {
      await bullMQRuntime.close();
    }
  });
});
