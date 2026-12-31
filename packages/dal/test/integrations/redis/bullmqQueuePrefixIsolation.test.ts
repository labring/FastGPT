import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BullMQQueueManager } from '@fastgpt/dal/redis/bullmq/queue-manager';
import { BullMQWorkerManager } from '@fastgpt/dal/redis/bullmq/worker-manager';
import { RedisRuntime, asRedisLogicalKey, toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime';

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

  const receivedByA: string[] = [];
  const receivedByB: string[] = [];

  let runtimeA!: RedisRuntime;
  let runtimeB!: RedisRuntime;
  let queueManagerA!: BullMQQueueManager;
  let queueManagerB!: BullMQQueueManager;
  let workerManagerA!: BullMQWorkerManager;
  let workerManagerB!: BullMQWorkerManager;

  /** 构造一个独立实例：同一 Redis、同一队列名，只有队列前缀不同。 */
  const createInstance = (prefix: string) => {
    const runtime = new RedisRuntime({ redisUrl: redisUrl! });
    const queueManager = new BullMQQueueManager({
      redisRuntime: runtime,
      logger: silentLogger,
      closeTimeoutMs: 2000,
      queuePrefix: prefix
    });
    const workerManager = new BullMQWorkerManager({
      redisRuntime: runtime,
      logger: silentLogger,
      closeTimeoutMs: 2000,
      workerLifecycle: { restartOnClose: false, resumeOnPause: false, restartDelayMs: 100 },
      getState: () => 'running',
      queuePrefix: prefix
    });
    return { runtime, queueManager, workerManager };
  };

  beforeAll(() => {
    const instanceA = createInstance(prefixA);
    const instanceB = createInstance(prefixB);

    runtimeA = instanceA.runtime;
    queueManagerA = instanceA.queueManager;
    workerManagerA = instanceA.workerManager;
    runtimeB = instanceB.runtime;
    queueManagerB = instanceB.queueManager;
    workerManagerB = instanceB.workerManager;

    workerManagerA.getWorker(queueName, async (job) => {
      receivedByA.push(job.id ?? '');
    });
    workerManagerB.getWorker(queueName, async (job) => {
      receivedByB.push(job.id ?? '');
    });
  });

  afterAll(async () => {
    await queueManagerA
      ?.getQueue(queueName)
      .obliterate({ force: true })
      .catch(() => undefined);
    await queueManagerB
      ?.getQueue(queueName)
      .obliterate({ force: true })
      .catch(() => undefined);
    await queueManagerA?.close();
    await queueManagerB?.close();
    await workerManagerA?.close();
    await workerManagerB?.close();
    await runtimeA
      ?.getCommandConnection()
      .del(toPhysicalRedisKey(runtimeLogicalKey))
      .catch(() => undefined);
    await runtimeA?.close();
    await runtimeB?.close();
  });

  it('共用同一 Redis 时两个实例各自使用独立队列前缀', () => {
    expect(queueManagerA.getQueue(queueName).opts.prefix).toBe(prefixA);
    expect(queueManagerB.getQueue(queueName).opts.prefix).toBe(prefixB);
  });

  it('任务只被同前缀的 Worker 消费，另一前缀的 Worker 不会取走', async () => {
    await queueManagerA.getQueue(queueName).add('ping', { marker: 'a' }, { jobId });

    expect(await waitFor(() => receivedByA.length === 1, 15000)).toBe(true);
    expect(receivedByA).toEqual([jobId]);

    // 留出足够窗口，确认另一前缀的 Worker 不会消费同一任务。
    await sleep(1500);
    expect(receivedByB).toEqual([]);
  });

  it('普通运行态 Redis 键不受队列前缀隔离', async () => {
    const clientA = runtimeA.getCommandConnection();
    const clientB = runtimeB.getCommandConnection();

    await clientA.set(toPhysicalRedisKey(runtimeLogicalKey), 'shared');

    expect(await clientB.get(toPhysicalRedisKey(runtimeLogicalKey))).toBe('shared');
  });
});
