import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3_TTL_BATCH_KEYS_CHUNK_SIZE } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { s3FileDeleteMQService, type S3MQJobData } from '@fastgpt/dal/redis/bullmq';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { S3Buckets, S3_OBJECT_DELETE_DELAY_MS } from '@fastgpt/service/common/s3/config/constants';
import { removeS3TTL, scheduleS3Deletion } from '@fastgpt/service/common/s3/utils';

const { S3BaseBucket } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/buckets/base')
>('@fastgpt/service/common/s3/buckets/base');
const { clearExpiredMinioFiles, flushS3TtlRecords } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/lifecycle/cleanup')
>('@fastgpt/service/common/s3/lifecycle/cleanup');
const { executeS3DeleteJob } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/queue/delete')
>('@fastgpt/service/common/s3/queue/delete');

const privateBucketName = S3Buckets.private;
const s3TtlCollection = () => connectionMongo.connection.db!.collection('s3_ttls');

describe('S3 Transactional Outbox end-to-end integration', () => {
  let originalS3BucketMap: typeof global.s3BucketMap;
  let storage: ReturnType<typeof createVitestStorageMock>;
  let bucket: InstanceType<typeof S3BaseBucket>;

  beforeEach(async () => {
    originalS3BucketMap = global.s3BucketMap;
    storage = createVitestStorageMock({ vi, bucketName: privateBucketName });
    bucket = new S3BaseBucket(storage, undefined);
    global.s3BucketMap = { [privateBucketName]: bucket };
    await s3TtlCollection().deleteMany({});
  });

  afterEach(async () => {
    global.s3BucketMap = originalS3BucketMap;
    await s3TtlCollection().deleteMany({});
    vi.restoreAllMocks();
  });

  it('commits chunked 0s batch keys (>500), flushes only current tx records without scanning unrelated TTLs, and physically deletes all objects', async () => {
    const unrelatedKey = 'dataset/other/keep-until-cron.txt';
    await storage.uploadObject({ key: unrelatedKey, body: Buffer.from('keep') });
    const unrelatedDoc = await injectRepo(S3TtlRepoToken).create({
      bucketName: privateBucketName,
      minioKey: unrelatedKey,
      expiredTime: new Date(Date.now() - 60_000)
    });

    const totalKeys = S3_TTL_BATCH_KEYS_CHUNK_SIZE + 20;
    const keys = Array.from({ length: totalKeys }, (_, i) => `dataset/ds-batch/item-${i}.bin`);
    for (const key of keys) {
      await storage.uploadObject({ key, body: Buffer.from('x') });
    }

    const dispatchedJobs: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatchedJobs.push(data);
    });

    await runInTransaction(
      async (tx) => {
        await scheduleS3Deletion({
          bucketName: 'private',
          keys,
          delayMs: 0,
          tx
        });
      },
      { dialect: 'mongo' }
    );

    // 仅冲刷本次事务写入的 2 个分片（500 + 20），不触碰库中已存在的其他过期记录。
    expect(dispatchedJobs).toHaveLength(2);
    expect(dispatchedJobs[0].keys).toHaveLength(S3_TTL_BATCH_KEYS_CHUNK_SIZE);
    expect(dispatchedJobs[1].keys).toHaveLength(20);
    expect(dispatchedJobs[0].dedupeId).toBeTruthy();
    expect(dispatchedJobs[1].dedupeId).toBeTruthy();
    expect(dispatchedJobs[0].dedupeId).not.toBe(dispatchedJobs[1].dedupeId);

    // 未关联的历史过期记录仍保留在 s3_ttls 中，证明 afterCommit 未执行全表扫描。
    const remainingDocs = await s3TtlCollection().find({}).toArray();
    expect(remainingDocs).toHaveLength(1);
    expect(String(remainingDocs[0]._id)).toBe(unrelatedDoc._id);

    for (const job of dispatchedJobs) {
      await executeS3DeleteJob(job);
    }

    for (const key of keys) {
      expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: false });
    }
    expect(await storage.checkObjectExists({ key: unrelatedKey })).toMatchObject({ exists: true });
  });

  it('rolls back all 0s and delayed S3 Outbox entries when transaction aborts, leaving S3 objects untouched', async () => {
    const singleKey = 'dataset/ds-rb/single.txt';
    const batchKey = 'dataset/ds-rb/batch.txt';
    const prefixKey = 'chat/app-rb/chat-1/file.txt';
    const delayedKey = 'dataset/ds-rb/delayed.txt';

    for (const key of [singleKey, batchKey, prefixKey, delayedKey]) {
      await storage.uploadObject({ key, body: Buffer.from('alive') });
    }

    const addJobSpy = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);

    await expect(
      runInTransaction(
        async (tx) => {
          await scheduleS3Deletion({ bucketName: 'private', key: singleKey, delayMs: 0, tx });
          await scheduleS3Deletion({ bucketName: 'private', keys: [batchKey], delayMs: 0, tx });
          await scheduleS3Deletion({
            bucketName: 'private',
            prefix: 'chat/app-rb/chat-1/',
            delayMs: 0,
            tx
          });
          await scheduleS3Deletion({
            bucketName: 'private',
            key: delayedKey,
            delayMs: S3_OBJECT_DELETE_DELAY_MS,
            tx
          });
          throw new Error('simulated db failure');
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('simulated db failure');

    expect(addJobSpy).not.toHaveBeenCalled();
    expect(await s3TtlCollection().countDocuments({})).toBe(0);
    for (const key of [singleKey, batchKey, prefixKey, delayedKey]) {
      expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: true });
    }
  });

  it('persists 0s Outbox records through Redis/MQ outage and recovers cleanly via Cron fallback', async () => {
    const prefixObj1 = 'sandbox/archive-v2/sb-outage/gen1.tar.zst';
    const prefixObj2 = 'sandbox/archive-v2/sb-outage/gen2.tar.zst';
    const legacyObj = 'sandbox/archive/sb-outage/package.zip';
    const batchObj = 'dataset/ds-outage/doc.pdf';

    for (const key of [prefixObj1, prefixObj2, legacyObj, batchObj]) {
      await storage.uploadObject({ key, body: Buffer.from('payload') });
    }

    // 1. 模拟 Redis/BullMQ 宕机：业务事务依然原子提交并落库 Outbox 记录。
    const addJobSpy = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockRejectedValue(new Error('redis connection refused'));

    await runInTransaction(
      async (tx) => {
        await scheduleS3Deletion({
          bucketName: 'private',
          prefix: 'sandbox/archive-v2/sb-outage/',
          delayMs: 0,
          tx
        });
        await scheduleS3Deletion({
          bucketName: 'private',
          keys: [batchObj],
          delayMs: 0,
          tx
        });
      },
      { dialect: 'mongo' }
    );

    expect(await s3TtlCollection().countDocuments({})).toBe(2);
    expect(await storage.checkObjectExists({ key: prefixObj1 })).toMatchObject({ exists: true });
    expect(await storage.checkObjectExists({ key: batchObj })).toMatchObject({ exists: true });

    // 2. 模拟 Redis 恢复，Cron 扫出残留 Outbox 并派发给 worker 完成物理清理。
    const recoveredJobs: S3MQJobData[] = [];
    addJobSpy.mockReset().mockImplementation(async (data) => {
      recoveredJobs.push(data);
    });

    await clearExpiredMinioFiles();

    expect(recoveredJobs).toHaveLength(2);
    expect(await s3TtlCollection().countDocuments({})).toBe(0);

    for (const job of recoveredJobs) {
      await executeS3DeleteJob(job);
    }

    expect(await storage.checkObjectExists({ key: prefixObj1 })).toMatchObject({ exists: false });
    expect(await storage.checkObjectExists({ key: prefixObj2 })).toMatchObject({ exists: false });
    expect(await storage.checkObjectExists({ key: batchObj })).toMatchObject({ exists: false });
    // 旧前缀 sandbox/archive/ 绝对不受影响。
    expect(await storage.checkObjectExists({ key: legacyObj })).toMatchObject({ exists: true });
  });

  it('handles Write-Ahead upload TTL commit vs rollback and supports expiredTime: null without TTL', async () => {
    const committedKey = 'dataset/ds-wa/committed.txt';
    const rolledBackKey = 'dataset/ds-wa/rolled-back.txt';
    const permanentKey = 'chat/app-1/user-1/chat-1/invoke-output.txt';

    await bucket.uploadFileByBody({
      key: committedKey,
      body: Buffer.from('commit-me'),
      filename: 'committed.txt',
      expiredTime: new Date(Date.now() + 3600_000)
    });
    await bucket.uploadFileByBody({
      key: rolledBackKey,
      body: Buffer.from('rollback-me'),
      filename: 'rolled-back.txt',
      expiredTime: new Date(Date.now() - 1000)
    });
    const permanentRes = await bucket.uploadFileByBody({
      key: permanentKey,
      body: Buffer.from('no-ttl'),
      filename: 'invoke-output.txt',
      expiredTime: null
    });
    expect(permanentRes.key).toBe(permanentKey);
    expect(permanentRes.accessUrl).toBeTruthy();

    // 仅 committedKey 和 rolledBackKey 写入了 TTL，permanentKey 无 TTL 记录。
    expect(await s3TtlCollection().find({ minioKey: permanentKey }).toArray()).toHaveLength(0);

    // committedKey 随事务提交转正；rolledBackKey 随事务回滚保留 TTL。
    await runInTransaction(
      async (tx) => {
        await removeS3TTL({ key: committedKey, bucketName: 'private', tx });
      },
      { dialect: 'mongo' }
    );
    await expect(
      runInTransaction(
        async (tx) => {
          await removeS3TTL({ key: rolledBackKey, bucketName: 'private', tx });
          throw new Error('biz write failed');
        },
        { dialect: 'mongo' }
      )
    ).rejects.toThrow('biz write failed');

    const dispatchedJobs: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatchedJobs.push(data);
    });

    await clearExpiredMinioFiles();
    expect(dispatchedJobs).toEqual([{ bucketName: privateBucketName, key: rolledBackKey }]);

    for (const job of dispatchedJobs) {
      await executeS3DeleteJob(job);
    }

    expect(await storage.checkObjectExists({ key: committedKey })).toMatchObject({ exists: true });
    expect(await storage.checkObjectExists({ key: permanentKey })).toMatchObject({ exists: true });
    expect(await storage.checkObjectExists({ key: rolledBackKey })).toMatchObject({
      exists: false
    });
    expect(await s3TtlCollection().countDocuments({})).toBe(0);
  });

  it('produces identical dedupeId across concurrent afterCommit flush and Cron fallback for batch keys', async () => {
    const batchKeys = ['dataset/ds-race/a.txt', 'dataset/ds-race/b.txt'];
    for (const key of batchKeys) {
      await storage.uploadObject({ key, body: Buffer.from('race') });
    }
    const created = await injectRepo(S3TtlRepoToken).createBatchKeys({
      bucketName: privateBucketName,
      keys: batchKeys,
      expiredTime: new Date(Date.now() - 1000)
    });
    expect(created).toHaveLength(1);

    const dispatched: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      // 模拟并发投递时双方都尚未删掉 s3_ttls 记录
      await new Promise((resolve) => setTimeout(resolve, 10));
      dispatched.push(data);
    });

    await Promise.all([flushS3TtlRecords(created), clearExpiredMinioFiles()]);

    expect(dispatched.length).toBeGreaterThanOrEqual(1);
    for (const job of dispatched) {
      expect(job).toEqual({
        bucketName: privateBucketName,
        keys: batchKeys,
        dedupeId: created[0]._id
      });
      await executeS3DeleteJob(job);
    }

    for (const key of batchKeys) {
      expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: false });
    }
    expect(await s3TtlCollection().countDocuments({})).toBe(0);
  });
});
