import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BullMQBinding } from '@fastgpt/dal/redis/bullmq/binding';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import { RedisBullMQRuntime } from '@fastgpt/dal/redis/bullmq/runtime';
import {
  buildWorkflowScheduleJobId,
  WorkflowAsyncMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import type { Processor, QueueOptions, WorkerOptions } from '@fastgpt/dal/redis/bullmq/types';
import { RedisRuntime } from '@fastgpt/dal/redis/runtime';
import { parseStreamEntries } from '../../../redis/runtime/parse';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('WorkflowAsyncMQService Redis disconnect-replay deduplication', () => {
  const prefix = `wf_dedupe_${process.pid}_${Date.now()}`;
  let redisRuntime: RedisRuntime;
  let bullmqRuntime: RedisBullMQRuntime;
  let service: WorkflowAsyncMQService;

  class PrefixedBullMQBinding extends BullMQBinding {
    override getQueue<D, R = void>(name: QueueNames, opts?: Omit<QueueOptions, 'connection'>) {
      return bullmqRuntime.getQueue<D, R>(name, { ...opts, prefix });
    }
    override getWorker<D, R = void>(
      name: QueueNames,
      processor: Processor<D, R>,
      opts?: Omit<WorkerOptions, 'connection'>
    ) {
      return bullmqRuntime.getWorker<D, R>(name, processor, { ...opts, prefix });
    }
  }

  beforeAll(() => {
    redisRuntime = new RedisRuntime({ redisUrl: redisUrl! });
    bullmqRuntime = new RedisBullMQRuntime({
      redisRuntime,
      workerLifecycle: { restartOnClose: false, resumeOnPause: false }
    });
    service = new WorkflowAsyncMQService(new PrefixedBullMQBinding());
  });

  afterAll(async () => {
    const queue = service?.getQueue();
    const client = queue ? await queue.client.catch(() => undefined) : undefined;
    if (client instanceof Redis) client.stream?.resume?.();
    await queue?.obliterate({ force: true }).catch(() => undefined);
    await bullmqRuntime?.close().catch(() => undefined);
    await redisRuntime?.close().catch(() => undefined);
  });

  it('executes a fast job strictly once even when the producer socket drops before reading the add ACK', async () => {
    const targetAppId = '65f000000000000000000001';
    const targetSlotTime = 1765872000000;
    const targetJobId = buildWorkflowScheduleJobId({
      appId: targetAppId,
      slotTime: targetSlotTime
    });
    let targetAttempts = 0;
    const warmupDone = Promise.withResolvers<void>();
    const targetCompleted = Promise.withResolvers<void>();

    const activeWorker = service.getWorker(async (job) => {
      if (job.data.appId === targetAppId) targetAttempts += 1;
    });
    activeWorker.on('completed', (job) =>
      job.data.appId === targetAppId ? targetCompleted.resolve() : warmupDone.resolve()
    );

    const queue = service.getQueue();
    await Promise.all([queue.waitUntilReady(), activeWorker.waitUntilReady()]);
    const producerClient = await queue.client;
    if (!(producerClient instanceof Redis)) {
      throw new Error('Expected standalone ioredis client for socket-drop replay test');
    }

    // 预热 Lua 脚本缓存后暂停生产者读流：Worker 完成消费后断开连接，验证 ioredis 重发 add 不会二次建单。
    await service.enqueueScheduleTrigger({ appId: 'warmup', slotTime: 1 });
    await warmupDone.promise;

    producerClient.stream.pause();
    const enqueuePromise = service.enqueueScheduleTrigger({
      appId: targetAppId,
      slotTime: targetSlotTime,
      publishedVersionId: '65f000000000000000000099'
    });
    await targetCompleted.promise;

    producerClient.stream.destroy(new Error('simulated disconnect before add ACK'));
    await enqueuePromise;

    // 直接读取隔离队列事件流核对：重发 add 命中的结果已同步写入 Redis，无需固定延时等待。
    const rawEvents = await producerClient.xrange(
      `${prefix}:${QueueNames.workflowAsyncV2}:events`,
      '-',
      '+'
    );
    const targetEvents = parseStreamEntries({ operation: 'XRANGE', rawEntries: rawEvents })
      .map(({ fields }) => fields)
      .filter((entry) => entry.jobId === targetJobId || entry.deduplicationId === targetJobId);
    expect(targetEvents.filter((entry) => entry.event === 'added')).toHaveLength(1);
    expect(
      targetEvents.some((entry) => entry.event === 'duplicated' || entry.event === 'deduplicated')
    ).toBe(true);
    expect(targetAttempts).toBe(1);
  }, 15_000);
});
