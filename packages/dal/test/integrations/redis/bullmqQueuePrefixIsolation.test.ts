import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisBullMQRuntime } from '../../../redis/bullmq/runtime';
import { RedisRuntime } from '../../../redis/runtime/connection';
import { asRedisLogicalKey, toPhysicalRedisKey } from '../../../redis/runtime/keyspace';

// 严格仅读取显式集成变量，避免误连开发库。
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
};

describeWithRedis('BullMQ 队列前缀隔离（真实 Redis 双实例）', () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const queueName = `prefix_isolation_${suffix}`;
  const prefixA = `bull_iso_a_${suffix}`;
  const prefixB = `bull_iso_b_${suffix}`;
  const jobId = `prefix_isolation_job_${suffix}`;
  const runtimeLogicalKey = asRedisLogicalKey(`prefix_isolation:${suffix}:runtime`);

  const receivedByA: { id: string; payload: unknown }[] = [];
  const receivedByB: { id: string; payload: unknown }[] = [];

  let runtimeA!: RedisRuntime;
  let runtimeB!: RedisRuntime;
  let bullRuntimeA!: RedisBullMQRuntime;
  let bullRuntimeB!: RedisBullMQRuntime;

  /**
   * 构造一个独立实例：同一 Redis、同一队列名，只有队列前缀不同。
   * 前缀走生产入口：构造前设置 BULLMQ_QUEUE_PREFIX，构造后立即恢复宿主配置。
   */
  const createInstance = (prefix: string) => {
    const previousPrefix = process.env.BULLMQ_QUEUE_PREFIX;
    process.env.BULLMQ_QUEUE_PREFIX = prefix;
    try {
      const redisRuntime = new RedisRuntime({ redisUrl: redisUrl! });
      const bullRuntime = new RedisBullMQRuntime({
        redisRuntime,
        logger: silentLogger,
        closeTimeoutMs: 2000
      });
      return { redisRuntime, bullRuntime };
    } finally {
      if (previousPrefix === undefined) {
        delete process.env.BULLMQ_QUEUE_PREFIX;
      } else {
        process.env.BULLMQ_QUEUE_PREFIX = previousPrefix;
      }
    }
  };

  beforeAll(() => {
    const instanceA = createInstance(prefixA);
    const instanceB = createInstance(prefixB);

    runtimeA = instanceA.redisRuntime;
    bullRuntimeA = instanceA.bullRuntime;
    runtimeB = instanceB.redisRuntime;
    bullRuntimeB = instanceB.bullRuntime;

    // 先只启动 A 的 Worker：验证 B 的同名同 ID 任务不会被另一前缀取走。
    bullRuntimeA.getWorker(queueName, async (job) => {
      receivedByA.push({ id: job.id ?? '', payload: job.data });
    });
  });

  afterAll(async () => {
    await bullRuntimeA
      ?.getQueue(queueName)
      .obliterate({ force: true })
      .catch(() => undefined);
    await bullRuntimeB
      ?.getQueue(queueName)
      .obliterate({ force: true })
      .catch(() => undefined);
    await bullRuntimeA?.close();
    await bullRuntimeB?.close();
    await runtimeA
      ?.getCommandConnection()
      .del(toPhysicalRedisKey(runtimeLogicalKey))
      .catch(() => undefined);
    await runtimeA?.close();
    await runtimeB?.close();
  });

  it('共用同一 Redis 时两个实例各自使用独立队列前缀', () => {
    expect(bullRuntimeA.getQueue(queueName).opts.prefix).toBe(prefixA);
    expect(bullRuntimeB.getQueue(queueName).opts.prefix).toBe(prefixB);
  });

  it('两侧各自入队同名同 ID 的任务时只被同前缀的 Worker 消费', async () => {
    // 两端各自入队同名同 ID、不同载荷的任务。
    await bullRuntimeA.getQueue(queueName).add('ping', { marker: 'a' }, { jobId });
    await bullRuntimeB.getQueue(queueName).add('ping', { marker: 'b' }, { jobId });

    // A 的 Worker 已启动：先确认 A 消费的是自己的载荷。
    expect(await waitFor(() => receivedByA.length === 1, 15000)).toBe(true);
    expect(receivedByA).toEqual([{ id: jobId, payload: { marker: 'a' } }]);

    // A 完成时，B 的任务仍处于等待状态，未被另一前缀取走。
    expect(receivedByB).toEqual([]);
    expect(await bullRuntimeB.getQueue(queueName).getWaitingCount()).toBe(1);

    // 再启动 B 的 Worker：验证 B 消费的是自己的载荷，而不是 A 的。
    bullRuntimeB.getWorker(queueName, async (job) => {
      receivedByB.push({ id: job.id ?? '', payload: job.data });
    });

    expect(await waitFor(() => receivedByB.length === 1, 15000)).toBe(true);
    expect(receivedByB).toEqual([{ id: jobId, payload: { marker: 'b' } }]);

    // 各自只消费一次自己的任务。
    expect(receivedByA).toHaveLength(1);
    expect(receivedByB).toHaveLength(1);
    expect(await bullRuntimeB.getQueue(queueName).getWaitingCount()).toBe(0);
  });

  it('普通运行态 Redis 键不受队列前缀隔离', async () => {
    const clientA = runtimeA.getCommandConnection();
    const clientB = runtimeB.getCommandConnection();

    await clientA.set(toPhysicalRedisKey(runtimeLogicalKey), 'shared');

    expect(await clientB.get(toPhysicalRedisKey(runtimeLogicalKey))).toBe('shared');
  });
});
