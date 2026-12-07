import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUSINESS_JOB_IDS = [
  'wechat-poll:share-id-1',
  'wechat-reply:share-id-1:binding-key-1:msg-1',
  'wechat-reply:share-id-1:msg-1',
  'accountCancellation:cancel-id-1'
] as const;

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

describeWithRedis('BullMQ business jobId Redis integration', () => {
  const queueName = `compat_jobid_${process.pid}_${Date.now()}`;
  let connection: Redis;
  let queue: Queue;

  beforeAll(async () => {
    connection = new Redis(redisUrl!, {
      maxRetriesPerRequest: null,
      connectTimeout: 5000
    });
    queue = new Queue(queueName, { connection });
    await queue.waitUntilReady();
  });

  afterAll(async () => {
    if (queue) {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close().catch(() => undefined);
    }
    if (connection) {
      await connection.quit().catch(() => connection.disconnect());
    }
  });

  it('enqueues and retrieves all colon-delimited business jobIds on real Redis', async () => {
    for (const jobId of BUSINESS_JOB_IDS) {
      const added = await queue.add('compat', { jobId }, { jobId });
      expect(added.id).toBe(jobId);
      const fetched = await queue.getJob(jobId);
      expect(fetched?.id).toBe(jobId);
      expect(fetched?.data).toEqual({ jobId });
    }
  });
});
