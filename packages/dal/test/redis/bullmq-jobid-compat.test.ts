import { createRequire } from 'node:module';
import { Job, Queue, type MinimalQueue } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUSINESS_JOB_IDS = [
  'wechat-poll:share-id-1',
  'wechat-reply:share-id-1:binding-key-1:msg-1',
  'wechat-reply:share-id-1:msg-1',
  'accountCancellation:cancel-id-1'
] as const;

const createUnitMinimalQueue = (): MinimalQueue => ({
  name: 'compat-unit',
  qualifiedName: 'bull:compat-unit',
  opts: {},
  keys: {},
  closing: undefined,
  redisVersion: '7.2.0',
  client: Promise.resolve({} as Awaited<MinimalQueue['client']>),
  toKey: (type: string) => `bull:compat-unit:${type}`,
  waitUntilReady: async () => ({}) as Awaited<MinimalQueue['client']>,
  removeListener: () => createUnitMinimalQueue(),
  emit: () => false,
  on: () => createUnitMinimalQueue(),
  trace: async (_spanKind, _operation, _destination, callback) => callback()
});

describe('BullMQ business jobId compatibility', () => {
  it('resolves patched uuid >= 11.1.1 under bullmq', () => {
    const require = createRequire(import.meta.url);
    const bullmqRequire = createRequire(require.resolve('bullmq/package.json'));
    const uuidPkg = bullmqRequire('uuid/package.json') as { version: string };
    const [major, minor, patch] = uuidPkg.version.split('.').map(Number);

    expect(major > 11 || (major === 11 && (minor > 1 || (minor === 1 && patch >= 1)))).toBe(true);
  });

  it.each(BUSINESS_JOB_IDS)('accepts existing colon-delimited jobId %s in Job', (jobId) => {
    const job = new Job(createUnitMinimalQueue(), 'compat-test', { jobId }, { jobId });
    expect(job.opts.jobId).toBe(jobId);
  });
});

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
