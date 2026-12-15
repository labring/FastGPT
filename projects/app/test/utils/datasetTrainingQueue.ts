import { randomUUID } from 'node:crypto';
import { bullMQ } from '@fastgpt/dal/redis/bullmq';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import { RedisBullMQRuntime } from '@fastgpt/dal/redis/bullmq/runtime';
import type { Processor, QueueOptions, WorkerOptions } from '@fastgpt/dal/redis/bullmq/types';
import { closeRedisRuntime, configureRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { restoreMockRedisRuntime } from '@test/mocks/common/redis';
import { syncModelTestHandleToRedis } from '@test/modelCache';

/** 每个用例使用独立 BullMQ 前缀，避免上一个用例的 Job、去重键或 stalled-check 影响本次执行。 */
export const openTrainingQueue = async (redisUrl: string | undefined) => {
  if (!redisUrl) throw new Error('FASTGPT_TEST_REDIS_URL must point to a dedicated test Redis');

  const restoreDefaultRedisRuntime = async () => {
    await closeRedisRuntime();
    restoreMockRedisRuntime();
    await syncModelTestHandleToRedis();
  };

  await closeRedisRuntime();
  let prefix: string;
  let runtime: RedisBullMQRuntime;
  try {
    const redisRuntime = configureRedisRuntime({ redisUrl });
    await syncModelTestHandleToRedis();
    prefix = `test-document-training-${randomUUID()}`;
    runtime = new RedisBullMQRuntime({
      redisRuntime,
      hookName: prefix
    });
  } catch (error) {
    // 切换或同步真实 Redis 失败时回滚到默认内存替身，避免污染同 worker 后续用例并保留原始错误。
    try {
      await restoreDefaultRedisRuntime();
    } catch {}
    throw error;
  }
  // 默认绑定是 vi.fn，spyOn 会复用它。临时替换方法，清理时恢复原来的替身。
  const { getQueue, getWorker } = bullMQ;
  const defaultGetQueue = getQueue.bind(bullMQ);
  const defaultGetWorker = getWorker.bind(bullMQ);
  const trainingQueueNames = new Set([QueueNames.datasetTraining, QueueNames.collectionUpdate]);
  const queues = new Set<{ obliterate: (opts: { force: boolean }) => Promise<void> }>();
  const workers = new Set<{ close: () => Promise<void> }>();
  bullMQ.getQueue = <DataType, ReturnType = void>(
    name: QueueNames,
    opts?: Omit<QueueOptions, 'connection'>
  ) => {
    if (!trainingQueueNames.has(name)) return defaultGetQueue<DataType, ReturnType>(name, opts);

    const queue = runtime.getQueue<DataType, ReturnType>(name, { ...opts, prefix });
    queues.add(queue);
    return queue;
  };
  bullMQ.getWorker = <DataType, ReturnType = void>(
    name: QueueNames,
    processor: Processor<DataType, ReturnType>,
    opts?: Omit<WorkerOptions, 'connection'>
  ) => {
    if (!trainingQueueNames.has(name)) {
      return defaultGetWorker<DataType, ReturnType>(name, processor, opts);
    }

    const worker = runtime.getWorker<DataType, ReturnType>(name, processor, { ...opts, prefix });
    workers.add(worker);
    return worker;
  };
  return {
    prefix,
    async close() {
      try {
        await Promise.all(Array.from(workers, (worker) => worker.close()));
        await Promise.all(Array.from(queues, (queue) => queue.obliterate({ force: true })));
      } finally {
        bullMQ.getQueue = getQueue;
        bullMQ.getWorker = getWorker;
        await restoreDefaultRedisRuntime();
      }
    }
  };
};
