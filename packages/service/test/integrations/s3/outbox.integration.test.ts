import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import {
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  S3TtlClaimedForDeletionError
} from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { s3FileDeleteMQService, type S3MQJobData } from '@fastgpt/dal/redis/bullmq';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { S3Buckets, S3_OBJECT_DELETE_DELAY_MS } from '@fastgpt/service/common/s3/config/constants';
import * as siteAvatarReferences from '@fastgpt/service/common/s3/siteAvatarReferences';
import { buildSandboxArchiveObjectKey } from '@fastgpt/service/common/s3/sources/sandbox';
import { removeS3TTL, scheduleS3Deletion } from '@fastgpt/service/common/s3/utils';
import { clearChatCollection, countChatDocs, insertChatDoc } from '@test/utils/chatFixture';
import {
  clearChatItemCollection,
  countChatItemDocs,
  findOneChatItemDoc
} from '@test/utils/chatItemFixture';
import { failChatRound, finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import { deleteChatResourcesBySource, rebindChatId } from '@fastgpt/service/core/chat/delete';
import { prepareChatRound } from '@fastgpt/service/core/chat/utils/prepare';

vi.unmock('@fastgpt/service/common/s3/sources/chat');

const { mongoSessionRun: realMongoSessionRun } = await vi.importActual<
  typeof import('@fastgpt/service/common/mongo/sessionRun')
>('@fastgpt/service/common/mongo/sessionRun');

const { S3BaseBucket } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/buckets/base')
>('@fastgpt/service/common/s3/buckets/base');
const { clearExpiredMinioFiles } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/lifecycle/cleanup')
>('@fastgpt/service/common/s3/lifecycle/cleanup');
const { dispatchS3TtlRecord, flushS3TtlRecords } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/lifecycle/dispatcher')
>('@fastgpt/service/common/s3/lifecycle/dispatcher');
const { executeS3DeleteJob } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/queue/delete')
>('@fastgpt/service/common/s3/queue/delete');

const privateBucketName = S3Buckets.private;
const s3TtlCollection = () => connectionMongo.connection.db!.collection('s3_ttls');

class TestOutboxBucket extends S3BaseBucket {
  public override uploadStreamWithMultipart(
    params: Parameters<InstanceType<typeof S3BaseBucket>['uploadStreamWithMultipart']>[0]
  ) {
    return super.uploadStreamWithMultipart(params);
  }
}

describe('S3 Transactional Outbox end-to-end integration', () => {
  let originalS3BucketMap: typeof global.s3BucketMap;
  let storage: ReturnType<typeof createVitestStorageMock>;
  let bucket: TestOutboxBucket;

  beforeEach(async () => {
    originalS3BucketMap = global.s3BucketMap;
    storage = createVitestStorageMock({ vi, bucketName: privateBucketName });
    bucket = new TestOutboxBucket(storage, undefined);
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
    expect(dispatchedJobs[0].ttlId).toBeTruthy();
    expect(dispatchedJobs[1].ttlId).toBeTruthy();
    expect(dispatchedJobs[0].ttlId).not.toBe(dispatchedJobs[1].ttlId);

    expect(await s3TtlCollection().countDocuments({})).toBe(3);
    for (const job of dispatchedJobs) {
      await executeS3DeleteJob(job);
    }
    const remainingDocs = await s3TtlCollection().find({}).toArray();
    expect(remainingDocs).toHaveLength(1);
    expect(String(remainingDocs[0]._id)).toBe(unrelatedDoc._id);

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

  it('skips unsupported prefixes while deleting long and ordinary chat IDs in one batch', async () => {
    const sourceId = new Types.ObjectId().toString();
    const tmbId = new Types.ObjectId().toString();
    const teamId = new Types.ObjectId().toString();
    const sourceType = ChatSourceTypeEnum.app;
    const chatIds = ['会'.repeat(90), 'line\nbreak', 'normal'];
    const keys = [
      `chat/${sourceId}/${tmbId}/${chatIds[0]}/old.png`,
      `chat/app/${sourceId}/${tmbId}/normal/file/a.png`
    ];
    global.s3BucketMap = {
      [privateBucketName]: bucket,
      [S3Buckets.public]: new TestOutboxBucket(
        createVitestStorageMock({ vi, bucketName: S3Buckets.public }),
        undefined
      )
    };
    for (const chatId of chatIds) {
      await insertChatDoc({
        teamId,
        tmbId,
        sourceType,
        chatId,
        appId: sourceId,
        source: ChatSourceEnum.online,
        title: 'mixed'
      });
    }
    for (const key of keys) await storage.uploadObject({ key, body: Buffer.from('old') });
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await deleteChatResourcesBySource({ sourceId, sourceType, chatIds });
    expect(await countChatDocs({ appId: sourceId })).toBe(0);
    expect(enqueue.mock.calls.flatMap(([job]) => job.keys)).toEqual(keys);
  });

  it('freezes multi-page chat deletions and commits independently retryable shards for legacy prefixes', async () => {
    const id = new Types.ObjectId().toString();
    const prefix = `chat/app/${id}/member/fixed/file/`;
    const expiredTime = new Date(Date.now() - 1000);
    const lastModified = new Date(expiredTime.getTime() - 5000);
    const keys = Array.from({ length: 1001 }, (_, i) => prefix + i + '.png');
    for (const key of keys) storage.__putObject(key, { body: Buffer.from('x'), lastModified });
    const repo = injectRepo(S3TtlRepoToken);
    const original = await repo.createPrefix({
      bucketName: privateBucketName,
      prefixKey: prefix.slice(0, -5),
      expiredTime
    });
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    const model = connectionMongo.models.s3_ttls;
    // 真实清理后模拟临时目录被占用，回滚和成功提交都应保留原结果。
    const rm = fs.rm;
    const cleanup = vi.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
      await rm(path, options);
      if (String(path).includes('fastgpt-chat-delete-')) throw new Error('EBUSY');
    });
    const firstInsert = model.insertMany.bind(model);
    const insert = vi
      .spyOn(model, 'insertMany')
      .mockImplementationOnce(firstInsert)
      .mockRejectedValueOnce(new Error('second shard failed'));
    await expect(dispatchS3TtlRecord(original, async () => new Set())).rejects.toThrow(
      'second shard failed'
    );
    expect(insert).toHaveBeenCalledTimes(2);
    insert.mockRestore();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await s3TtlCollection().countDocuments()).toBe(1);
    expect(await s3TtlCollection().countDocuments({ prefixKey: original.prefixKey })).toBe(1);
    await expect(dispatchS3TtlRecord(original, async () => new Set())).resolves.toBe('converted');
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map(([job]) => job.keys?.length)).toEqual([500, 500, 1]);
    expect(new Set(enqueue.mock.calls.map(([job]) => job.ttlId)).size).toBe(3);
    expect(await s3TtlCollection().countDocuments({ prefixKey: original.prefixKey })).toBe(0);
    expect(await s3TtlCollection().countDocuments()).toBe(3);
    await executeS3DeleteJob(enqueue.mock.calls[0][0]);
    expect(await s3TtlCollection().countDocuments()).toBe(2);
    enqueue.mockClear();
    storage.__putObject(prefix + 'fresh.png', { body: Buffer.from('fresh'), lastModified });
    await clearExpiredMinioFiles();
    expect(enqueue.mock.calls).toHaveLength(2);
    for (const [job] of enqueue.mock.calls) await executeS3DeleteJob(job);
    expect([...storage.__objects.keys()]).toEqual([prefix + 'fresh.png']);
    expect(await s3TtlCollection().countDocuments()).toBe(0);
  });

  it('replays a lost chat deletion and failed acknowledgement without deleting new attachments for the same chatId', async () => {
    const sourceId = new Types.ObjectId().toString();
    const tmbId = new Types.ObjectId().toString();
    const chatId = 'wechat_same_user';
    const chat = {
      appId: sourceId,
      tmbId,
      teamId: new Types.ObjectId().toString(),
      sourceType: ChatSourceTypeEnum.app,
      chatId,
      source: ChatSourceEnum.online,
      title: 'old'
    };
    const scope = { sourceId, sourceType: chat.sourceType, chatIds: [chatId] };
    const prefix = `chat/app/${sourceId}/${tmbId}/${chatId}/file/`;
    const oldKey = prefix + 'old.png';
    const legacyKey = `chat/${sourceId}/${tmbId}/${chatId}/legacy.png`;
    const publicStorage = createVitestStorageMock({ vi, bucketName: S3Buckets.public });
    global.s3BucketMap = {
      [privateBucketName]: bucket,
      [S3Buckets.public]: new TestOutboxBucket(publicStorage, undefined)
    };
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await insertChatDoc(chat);
    await storage.uploadObject({ key: oldKey, body: Buffer.from('old') });
    await publicStorage.uploadObject({ key: legacyKey, body: Buffer.from('legacy') });
    const pendingKey = prefix + 'pending.png';
    await bucket.uploadFileByBody({
      key: pendingKey,
      filename: 'pending.png',
      body: Buffer.from('pending')
    });

    // 列举失败必须保留整条会话，不能先提交 Mongo 或回退为前缀任务。
    vi.mocked(publicStorage.listObjects).mockRejectedValueOnce(new Error('list unavailable'));
    await expect(deleteChatResourcesBySource(scope)).rejects.toThrow('list unavailable');
    expect(enqueue).not.toHaveBeenCalled();
    await deleteChatResourcesBySource(scope);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await removeS3TTL({ key: pendingKey, bucketName: 'private' });
    await insertChatDoc({ ...chat, title: 'new' });
    const newKey = prefix + 'new.png';
    storage.__putObject(newKey, {
      body: Buffer.from('new'),
      lastModified: new Date(Date.now() - 5000)
    });
    // 升级前遗留任务可能比新会话上传时间更晚入队，发现会话已重建要跳过。
    await executeS3DeleteJob(
      { bucketName: privateBucketName, prefix: `chat/app/${sourceId}/${tmbId}/${chatId}/` },
      Date.now()
    );
    expect(await storage.checkObjectExists({ key: newKey })).toMatchObject({ exists: true });
    enqueue.mockClear();
    // /reset 只改绑对话历史。新上传图片还在原目录，旧任务丢失后由扫描补投。
    await rebindChatId({
      sourceType: chat.sourceType,
      sourceId,
      oldChatId: chatId,
      newChatId: 'archived'
    });
    expect(enqueue).not.toHaveBeenCalled();
    await clearExpiredMinioFiles();
    const ack = vi
      .spyOn(connectionMongo.models.s3_ttls, 'deleteOne')
      .mockRejectedValueOnce(new Error('ack failed'));
    const jobs = enqueue.mock.calls.map(([job]) => job);
    await expect(executeS3DeleteJob(jobs[0])).rejects.toThrow('ack failed');
    ack.mockRestore();
    const newerKey = prefix + 'newer.png';
    await storage.uploadObject({ key: newerKey, body: Buffer.from('newer') });
    for (const job of jobs) await executeS3DeleteJob(job);
    expect(await storage.checkObjectExists({ key: oldKey })).toMatchObject({ exists: false });
    expect(await publicStorage.checkObjectExists({ key: legacyKey })).toMatchObject({
      exists: false
    });
    for (const key of [pendingKey, newKey, newerKey]) {
      expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: true });
    }
    expect(await s3TtlCollection().countDocuments()).toBe(0);
    await clearChatCollection();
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

    // 2. 模拟 Redis 恢复，推进至到期时间之后，Cron 扫出残留 Outbox 并派发给 worker 完成物理清理。
    await s3TtlCollection().updateMany({}, { $set: { expiredTime: new Date(Date.now() - 1000) } });
    const recoveredJobs: S3MQJobData[] = [];
    addJobSpy.mockReset().mockImplementation(async (data) => {
      recoveredJobs.push(data);
    });

    await clearExpiredMinioFiles();

    expect(recoveredJobs).toHaveLength(2);
    expect(await s3TtlCollection().countDocuments({})).toBe(2);

    for (const job of recoveredJobs) {
      await executeS3DeleteJob(job);
    }

    expect(await s3TtlCollection().countDocuments({})).toBe(0);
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
    expect(dispatchedJobs).toEqual([
      { bucketName: privateBucketName, key: rolledBackKey, ttlId: expect.any(String) }
    ]);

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

  it('produces identical ttlId across concurrent afterCommit flush and Cron fallback for batch keys', async () => {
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
      dispatched.push(data);
    });

    await Promise.all([flushS3TtlRecords(created), clearExpiredMinioFiles()]);

    expect(dispatched).toHaveLength(2);
    for (const job of dispatched) {
      expect(job).toEqual({
        bucketName: privateBucketName,
        keys: batchKeys,
        ttlId: created[0]._id
      });
      await executeS3DeleteJob(job);
    }

    for (const key of batchKeys) {
      expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: false });
    }
    expect(await s3TtlCollection().countDocuments({})).toBe(0);
  });

  it('preserves a recreated sandbox archive when a delayed deletion job from the previous sandbox runs later', async () => {
    const sandboxId = 'sb-recreate-race';
    const oldArchiveKey = buildSandboxArchiveObjectKey(sandboxId, 'gen-old-001');
    const newArchiveKey = buildSandboxArchiveObjectKey(sandboxId, 'gen-new-002');
    await storage.uploadObject({ key: oldArchiveKey, body: Buffer.from('old-archive-data') });

    // 1. 删除旧沙盒时队列暂停：按唯一代次 objectKey 写入 0s Outbox 记录，暂不执行 worker。
    const queuedOldJobs: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      queuedOldJobs.push(data);
    });
    await runInTransaction(
      async (tx) => {
        await scheduleS3Deletion({
          bucketName: 'private',
          key: oldArchiveKey,
          delayMs: 0,
          tx
        });
      },
      { dialect: 'mongo' }
    );
    expect(queuedOldJobs).toEqual([
      { bucketName: privateBucketName, key: oldArchiveKey, ttlId: expect.any(String) }
    ]);

    // 2. 同一来源和用户以相同 sandboxId 重建沙盒并完成新代次归档。
    await storage.uploadObject({ key: newArchiveKey, body: Buffer.from('new-archive-data') });

    // 3. 延迟的旧删除任务恢复执行：只删旧代次，绝不误删新归档。
    for (const job of queuedOldJobs) {
      await executeS3DeleteJob(job);
    }

    expect(await storage.checkObjectExists({ key: oldArchiveKey })).toMatchObject({
      exists: false
    });
    expect(await storage.checkObjectExists({ key: newArchiveKey })).toMatchObject({
      exists: true
    });
    const downloaded = await storage.downloadObject({ key: newArchiveKey });
    const chunks: Buffer[] = [];
    for await (const chunk of downloaded.body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString()).toBe('new-archive-data');
  });

  it('recovers completed >5 MiB streaming multipart archive even if process crashes before clearing multipart TTL, and commits cleanly on removeS3TTL', async () => {
    const sixMiB = Buffer.alloc(6 * 1024 * 1024, 0x42);
    const orphanKey = buildSandboxArchiveObjectKey('sb-mp-orphan', 'gen-mp-1');
    const committedKey = buildSandboxArchiveObjectKey('sb-mp-commit', 'gen-mp-2');

    // 1. 模拟 >5 MiB 分片完成合并后、删除 multipart TTL 前发生故障（Mongo deleteOne 抛错被捕获）。
    const s3TtlModel = connectionMongo.models.s3_ttls;
    const deleteOneSpy = vi
      .spyOn(s3TtlModel, 'deleteOne')
      .mockRejectedValueOnce(new Error('mongo transient failure after completeMultipartUpload'));

    try {
      await bucket.uploadStreamWithMultipart({
        key: orphanKey,
        body: Readable.from([sixMiB]),
        contentType: 'application/zstd',
        filename: 'gen-mp-1.tar.zst',
        expiredTime: new Date(Date.now() - 1000)
      });
    } finally {
      deleteOneSpy.mockRestore();
    }

    // S3 合并对象已存在，且库中同时保留独立的 Write-Ahead 对象 TTL 与未清理的 multipart TTL。
    expect(await storage.checkObjectExists({ key: orphanKey })).toMatchObject({ exists: true });
    const docsAfterCrash = await s3TtlCollection().find({ minioKey: orphanKey }).toArray();
    expect(docsAfterCrash).toHaveLength(2);

    // 把 multipart TTL 也推进到过期，运行 Cron + worker：
    // multipart TTL 遇 NoSuchUpload 幂等清除，独立的 Write-Ahead 对象 TTL 随后投递删除并物理清除 6 MiB 孤儿对象。
    await s3TtlCollection().updateMany(
      { minioKey: orphanKey },
      { $set: { expiredTime: new Date(Date.now() - 1000) } }
    );
    const dispatched: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatched.push(data);
    });

    await clearExpiredMinioFiles();
    expect(dispatched).toEqual([
      { bucketName: privateBucketName, key: orphanKey, ttlId: expect.any(String) }
    ]);
    for (const job of dispatched) {
      await executeS3DeleteJob(job);
    }
    expect(await storage.checkObjectExists({ key: orphanKey })).toMatchObject({ exists: false });
    expect(await s3TtlCollection().countDocuments({ minioKey: orphanKey })).toBe(0);

    // 2. 正常成功转正路径：完成 >5 MiB 分片上传后在事务内 removeS3TTL，所有 TTL 清空且对象持久保留。
    await bucket.uploadStreamWithMultipart({
      key: committedKey,
      body: Readable.from([sixMiB]),
      contentType: 'application/zstd',
      filename: 'gen-mp-2.tar.zst',
      expiredTime: new Date(Date.now() + 3600_000)
    });
    expect(await s3TtlCollection().countDocuments({ minioKey: committedKey })).toBe(1);

    await runInTransaction(
      async (tx) => {
        await removeS3TTL({ key: committedKey, bucketName: 'private', tx });
      },
      { dialect: 'mongo' }
    );
    expect(await s3TtlCollection().countDocuments({ minioKey: committedKey })).toBe(0);
    expect(await storage.checkObjectExists({ key: committedKey })).toMatchObject({ exists: true });

    // 3. 分片 Abort TTL 清理瞬态失败后业务成功转正：双记录并存时 removeS3TTL 必须精准删掉对象 TTL、
    // 仅留 Abort TTL；随后 Cron 遇 NoSuchUpload 幂等清理 Abort TTL，绝不派发删除任务、已转正对象完好无损。
    const dualRecordCommittedKey = buildSandboxArchiveObjectKey('sb-mp-dual-commit', 'gen-mp-3');
    const dualDeleteOneSpy = vi
      .spyOn(s3TtlModel, 'deleteOne')
      .mockRejectedValueOnce(new Error('mongo transient failure before removing multipart TTL'));
    try {
      await bucket.uploadStreamWithMultipart({
        key: dualRecordCommittedKey,
        body: Readable.from([sixMiB]),
        contentType: 'application/zstd',
        filename: 'gen-mp-3.tar.zst',
        expiredTime: new Date(Date.now() + 3600_000)
      });
    } finally {
      dualDeleteOneSpy.mockRestore();
    }
    expect(await s3TtlCollection().countDocuments({ minioKey: dualRecordCommittedKey })).toBe(2);

    await runInTransaction(
      async (tx) => {
        await removeS3TTL({ key: dualRecordCommittedKey, bucketName: 'private', tx });
      },
      { dialect: 'mongo' }
    );

    const remainingAfterCommit = await s3TtlCollection()
      .find({ minioKey: dualRecordCommittedKey })
      .toArray();
    expect(remainingAfterCommit).toHaveLength(1);
    expect(remainingAfterCommit[0].multipart?.uploadId).toBeTruthy();

    await s3TtlCollection().updateMany(
      { minioKey: dualRecordCommittedKey },
      { $set: { expiredTime: new Date(Date.now() - 1000) } }
    );
    const dualDispatched: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dualDispatched.push(data);
    });
    await clearExpiredMinioFiles();
    expect(dualDispatched).toEqual([]);
    expect(await s3TtlCollection().countDocuments({ minioKey: dualRecordCommittedKey })).toBe(0);
    expect(await storage.checkObjectExists({ key: dualRecordCommittedKey })).toMatchObject({
      exists: true
    });
  });

  it('reuses existing upload TTL in-place when scheduling 0s single-key deletion without duplicating Temp cleanup jobs', async () => {
    const tempKey = 'temp/team-1/once.csv';
    await bucket.uploadFileByBody({
      key: tempKey,
      body: Buffer.from('a,b\n1,2'),
      filename: 'once.csv',
      expiredTime: new Date(Date.now() + 3600_000)
    });
    expect(await s3TtlCollection().countDocuments({ minioKey: tempKey })).toBe(1);

    const dispatched: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatched.push(data);
    });

    await scheduleS3Deletion({ bucketName: 'private', key: tempKey, delayMs: 0 });

    // 复用既有 TTL 原地到期并冲刷，绝不残留第二条 1h TTL 导致重复派发。
    expect(dispatched).toEqual([
      { bucketName: privateBucketName, key: tempKey, ttlId: expect.any(String) }
    ]);
    expect(await s3TtlCollection().countDocuments({ minioKey: tempKey })).toBe(1);
    await executeS3DeleteJob(dispatched[0]);
    expect(await s3TtlCollection().countDocuments({ minioKey: tempKey })).toBe(0);
  });

  it('retries a failed Mongo acknowledgement after S3 deletion and only clears its own record', async () => {
    const key = 'dataset/ack/file.txt';
    await storage.uploadObject({ key, body: Buffer.from('old') });
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await scheduleS3Deletion({ bucketName: 'private', key, delayMs: 0 });
    const [job] = enqueue.mock.calls[0];
    const deleteOne = vi
      .spyOn(connectionMongo.models.s3_ttls, 'deleteOne')
      .mockRejectedValueOnce(new Error('ack unavailable'));

    await expect(executeS3DeleteJob(job)).rejects.toThrow('ack unavailable');
    expect(await storage.checkObjectExists({ key })).toMatchObject({ exists: false });
    expect(await s3TtlCollection().countDocuments({ minioKey: key })).toBe(1);
    deleteOne.mockRestore();

    // 旧任务缺少登记 ID，不能按 key 清除同名登记。
    await executeS3DeleteJob({ bucketName: privateBucketName, key });
    expect(await s3TtlCollection().countDocuments({ minioKey: key })).toBe(1);
    await executeS3DeleteJob(job);
    expect(await s3TtlCollection().countDocuments({ minioKey: key })).toBe(0);
  });

  it('preserves longer existing upload TTL via $max, flushes batch prefixes cleanly, and skips referenced site avatar on 0s public flush', async () => {
    // 1. 已有 1h 上传 TTL 时，60s 延迟删除走 $max 不得缩短原到期时间。
    const longLivedKey = 'dataset/ds-max/upload.txt';
    const oneHourLater = new Date(Date.now() + 3600_000);
    await injectRepo(S3TtlRepoToken).create({
      bucketName: privateBucketName,
      minioKey: longLivedKey,
      expiredTime: oneHourLater
    });
    await scheduleS3Deletion({
      bucketName: 'private',
      key: longLivedKey,
      delayMs: S3_OBJECT_DELETE_DELAY_MS
    });
    const maxDoc = await s3TtlCollection().findOne({ minioKey: longLivedKey });
    expect(maxDoc?.expiredTime?.getTime()).toBe(oneHourLater.getTime());

    // 2. 批量 prefixes 在单事务写入后提交即时冲刷并去重。
    const dispatched: S3MQJobData[] = [];
    vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatched.push(data);
    });
    await runInTransaction(
      async (tx) => {
        await scheduleS3Deletion({
          bucketName: 'private',
          prefixes: ['dataset/ds-p1/', 'dataset/ds-p2/', 'dataset/ds-p1/'],
          delayMs: 0,
          tx
        });
      },
      { dialect: 'mongo' }
    );
    expect(dispatched).toEqual([
      { bucketName: privateBucketName, prefix: 'dataset/ds-p1/', ttlId: expect.any(String) },
      { bucketName: privateBucketName, prefix: 'dataset/ds-p2/', ttlId: expect.any(String) }
    ]);
    for (const job of dispatched) await executeS3DeleteJob(job);
    expect(await s3TtlCollection().countDocuments({ prefixKey: { $exists: true } })).toBe(0);

    // 3. public 桶被站点配置引用的头像经 0s 即时冲刷时必须跳过投递并清除 TTL。
    const publicBucketName = S3Buckets.public;
    const publicStorage = createVitestStorageMock({ vi, bucketName: publicBucketName });
    const publicBucket = new S3BaseBucket(publicStorage, undefined);
    global.s3BucketMap = {
      ...global.s3BucketMap,
      [publicBucketName]: publicBucket
    };
    const siteAvatarKey = 'avatar/site/logo.png';
    await publicStorage.uploadObject({ key: siteAvatarKey, body: Buffer.from('logo') });
    vi.spyOn(siteAvatarReferences, 'getCurrentSiteAvatarKeys').mockResolvedValue(
      new Set([siteAvatarKey])
    );

    dispatched.length = 0;
    await scheduleS3Deletion({
      bucketName: 'public',
      key: siteAvatarKey,
      delayMs: 0
    });
    expect(dispatched).toEqual([]);
    expect(
      await s3TtlCollection().countDocuments({
        bucketName: publicBucketName,
        minioKey: siteAvatarKey
      })
    ).toBe(0);
    expect(await publicStorage.checkObjectExists({ key: siteAvatarKey })).toMatchObject({
      exists: true
    });
  });

  it('enforces atomic mutual exclusion between archive TTL promotion and Cron cleanup under deterministic interleavings', async () => {
    const repo = injectRepo(S3TtlRepoToken);

    // 入队返回后至物理删除前，单文件仍持有回收标记，不能被业务转正。
    const claimedFirstKey = buildSandboxArchiveObjectKey('sb-race-claim', 'gen-claim-1');
    await bucket.uploadFileByBody({
      key: claimedFirstKey,
      body: Buffer.from('stale-archive'),
      filename: 'gen-claim-1.tar.zst',
      expiredTime: new Date(Date.now() - 1000)
    });

    const dispatchedClaimed: S3MQJobData[] = [];
    const addJobSpy = vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      dispatchedClaimed.push(data);
    });
    await clearExpiredMinioFiles();
    addJobSpy.mockRestore();

    await expect(
      runInTransaction(
        async (tx) => removeS3TTL({ key: claimedFirstKey, bucketName: 'private', tx }),
        {
          dialect: 'mongo'
        }
      )
    ).rejects.toThrow(S3TtlClaimedForDeletionError);
    expect(dispatchedClaimed).toEqual([
      { bucketName: privateBucketName, key: claimedFirstKey, ttlId: expect.any(String) }
    ]);
    for (const job of dispatchedClaimed) {
      await executeS3DeleteJob(job);
    }
    expect(await storage.checkObjectExists({ key: claimedFirstKey })).toMatchObject({
      exists: false
    });
    expect(await s3TtlCollection().countDocuments({ minioKey: claimedFirstKey })).toBe(0);

    // 交错 1b：Cron 原子认领后队列投递失败（Redis 抖动）-> 记录保留且维持 deleting: true，
    // 业务转正仍被拒绝，下一轮 Cron 幂等重试并完成物理删除。
    const retryKey = buildSandboxArchiveObjectKey('sb-race-retry', 'gen-retry-1');
    await bucket.uploadFileByBody({
      key: retryKey,
      body: Buffer.from('retry-archive'),
      filename: 'gen-retry-1.tar.zst',
      expiredTime: new Date(Date.now() - 1000)
    });

    const outageSpy = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockRejectedValueOnce(new Error('redis down after claim'));
    await clearExpiredMinioFiles();
    outageSpy.mockRestore();

    const retainedDoc = await s3TtlCollection().findOne({ minioKey: retryKey });
    expect(retainedDoc?.deleting).toBe(true);
    await expect(
      runInTransaction(async (tx) => removeS3TTL({ key: retryKey, bucketName: 'private', tx }), {
        dialect: 'mongo'
      })
    ).rejects.toThrow(S3TtlClaimedForDeletionError);

    const retryDispatched: S3MQJobData[] = [];
    const retrySpy = vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async (data) => {
      retryDispatched.push(data);
    });
    await clearExpiredMinioFiles();
    retrySpy.mockRestore();

    expect(retryDispatched).toEqual([
      { bucketName: privateBucketName, key: retryKey, ttlId: expect.any(String) }
    ]);
    for (const job of retryDispatched) {
      await executeS3DeleteJob(job);
    }
    expect(await storage.checkObjectExists({ key: retryKey })).toMatchObject({ exists: false });

    // 交错 2：Cron 的 findExpired 已将到期记录读入内存，但在 dispatcher.claimForDeletion 前归档转正事务先提交。
    // 预期：转正成功（deletedCount === 1），dispatcher 随后 claimForDeletion 返回 false 并跳过入队，归档完好保留。
    const promotedFirstKey = buildSandboxArchiveObjectKey('sb-race-promote', 'gen-promote-1');
    await bucket.uploadFileByBody({
      key: promotedFirstKey,
      body: Buffer.from('promoted-archive'),
      filename: 'gen-promote-1.tar.zst',
      expiredTime: new Date(Date.now() - 1000)
    });

    const scannedPage = await repo.findExpired();
    const scannedRecord = scannedPage.items.find((item) => item.minioKey === promotedFirstKey);
    expect(scannedRecord).toBeDefined();

    // 在 Cron 拿到过期快照后、尚未执行 claimForDeletion 前，归档转正事务抢先提交。
    const promoted = await runInTransaction(
      async (tx) => removeS3TTL({ key: promotedFirstKey, bucketName: 'private', tx }),
      { dialect: 'mongo' }
    );
    expect(promoted?.deletedCount).toBe(1);

    const skippedDispatched: S3MQJobData[] = [];
    const skipAddJobSpy = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockImplementation(async (data) => {
        skippedDispatched.push(data);
      });
    const dispatchOutcome = await dispatchS3TtlRecord(scannedRecord!, async () => undefined);
    skipAddJobSpy.mockRestore();

    expect(dispatchOutcome).toBe('skipped');
    expect(skippedDispatched).toEqual([]);
    expect(await storage.checkObjectExists({ key: promotedFirstKey })).toMatchObject({
      exists: true
    });
    expect(await s3TtlCollection().countDocuments({ minioKey: promotedFirstKey })).toBe(0);
  });

  it('promotes human chat attachments atomically in prepareChatRound across prepare/finalize/fail paths and preserves permanent reuse', async () => {
    const teamId = new Types.ObjectId().toString();
    const tmbId = new Types.ObjectId().toString();
    const appId = new Types.ObjectId().toString();
    const versionId = new Types.ObjectId().toString();

    const originalSessionRunImpl = vi.mocked(mongoSessionRun).getMockImplementation();
    vi.mocked(mongoSessionRun).mockImplementation(realMongoSessionRun);

    try {
      // 场景 A：临时附件已过期且被 Cron 原子认领，首次投递因 Redis 故障失败。
      // prepareChatRound 在真实 MongoDB 事务中转正该附件时抛 S3TtlClaimedForDeletionError，
      // Human/AI 条目整体回滚；Redis 恢复后 Cron 物理删除该临时对象，不留失效附件引用。
      const claimedChatId = 'chat-two-phase-claimed';
      const claimedKey = `chat/app/${appId}/${tmbId}/${claimedChatId}/file/expired.txt`;
      await insertChatDoc({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: claimedChatId,
        source: ChatSourceEnum.online,
        title: 'claimed-case'
      });
      await bucket.uploadFileByBody({
        key: claimedKey,
        body: Buffer.from('temp-expired'),
        filename: 'expired.txt',
        expiredTime: new Date(Date.now() - 1000)
      });

      const outageSpy = vi
        .spyOn(s3FileDeleteMQService, 'addJob')
        .mockRejectedValueOnce(new Error('redis temporarily down'));
      await clearExpiredMinioFiles();
      outageSpy.mockRestore();

      await expect(
        prepareChatRound({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: claimedChatId,
          teamId,
          tmbId,
          source: ChatSourceEnum.online,
          responseChatItemId: 'round-claimed-1',
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                file: {
                  type: ChatFileTypeEnum.document,
                  name: 'expired.txt',
                  url: '',
                  key: claimedKey
                }
              }
            ]
          }
        })
      ).rejects.toThrow(S3TtlClaimedForDeletionError);
      expect(await countChatItemDocs({ appId, chatId: claimedChatId })).toBe(0);

      const recoveredJobs: S3MQJobData[] = [];
      const recoverSpy = vi
        .spyOn(s3FileDeleteMQService, 'addJob')
        .mockImplementation(async (data) => {
          recoveredJobs.push(data);
        });
      await clearExpiredMinioFiles();
      recoverSpy.mockRestore();
      expect(recoveredJobs).toEqual([
        { bucketName: privateBucketName, key: claimedKey, ttlId: expect.any(String) }
      ]);
      for (const job of recoveredJobs) {
        await executeS3DeleteJob(job);
      }
      expect(await storage.checkObjectExists({ key: claimedKey })).toMatchObject({ exists: false });

      // 场景 B：临时附件在 prepareChatRound 提交时仍有效，随 Human 消息同事务转正；
      // 即使后续工作流耗时或异常走 failChatRound，Cron 也不会删除该附件，对象与消息引用保持一致。
      const failChatId = 'chat-two-phase-fail';
      const promotedKey = `chat/app/${appId}/${tmbId}/${failChatId}/file/promoted.txt`;
      await insertChatDoc({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: failChatId,
        source: ChatSourceEnum.online,
        title: 'fail-round-case'
      });
      await bucket.uploadFileByBody({
        key: promotedKey,
        body: Buffer.from('promoted-at-prepare'),
        filename: 'promoted.txt',
        expiredTime: new Date(Date.now() + 60_000)
      });

      await prepareChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: failChatId,
        teamId,
        tmbId,
        source: ChatSourceEnum.online,
        responseChatItemId: 'round-fail-1',
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'promoted.txt',
                url: '',
                key: promotedKey
              }
            }
          ]
        }
      });
      expect(await s3TtlCollection().countDocuments({ minioKey: promotedKey })).toBe(0);

      const failDispatched: S3MQJobData[] = [];
      const failAddJobSpy = vi
        .spyOn(s3FileDeleteMQService, 'addJob')
        .mockImplementation(async (data) => {
          failDispatched.push(data);
        });
      await clearExpiredMinioFiles();
      failAddJobSpy.mockRestore();

      await failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: failChatId,
        responseChatItemId: 'round-fail-1',
        error: new Error('workflow failed after prepare')
      });

      const savedFailHuman = await findOneChatItemDoc({
        appId,
        chatId: failChatId,
        obj: ChatRoleEnum.Human
      });
      expect(savedFailHuman?.value?.[0]).toMatchObject({
        file: { key: promotedKey }
      });
      expect(failDispatched).toEqual([]);
      expect(await storage.checkObjectExists({ key: promotedKey })).toMatchObject({ exists: true });

      // 场景 C：原本就没有 TTL 的永久附件经 prepareChatRound -> finalizeChatRound 全链路保持幂等复用。
      const permChatId = 'chat-two-phase-perm';
      const permanentKey = `chat/app/${appId}/${tmbId}/${permChatId}/file/perm.txt`;
      await insertChatDoc({
        teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: permChatId,
        source: ChatSourceEnum.online,
        title: 'permanent-case'
      });
      await storage.uploadObject({ key: permanentKey, body: Buffer.from('permanent-attachment') });

      const permUserContent = {
        obj: ChatRoleEnum.Human as const,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'perm.txt',
              url: '',
              key: permanentKey
            }
          }
        ]
      };
      await prepareChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: permChatId,
        teamId,
        tmbId,
        source: ChatSourceEnum.online,
        responseChatItemId: 'round-perm-1',
        userContent: permUserContent
      });
      await finalizeChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: permChatId,
        versionId,
        teamId,
        tmbId,
        nodes: [],
        appChatConfig: {},
        userContent: permUserContent,
        aiContent: {
          dataId: 'round-perm-1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'done' } }]
        },
        source: ChatSourceEnum.online,
        durationSeconds: 1
      });

      const savedPermHuman = await findOneChatItemDoc({
        appId,
        chatId: permChatId,
        obj: ChatRoleEnum.Human
      });
      expect(savedPermHuman?.value?.[0]).toMatchObject({
        file: { key: permanentKey }
      });
      expect(await storage.checkObjectExists({ key: permanentKey })).toMatchObject({
        exists: true
      });
    } finally {
      if (originalSessionRunImpl) {
        vi.mocked(mongoSessionRun).mockImplementation(originalSessionRunImpl);
      } else {
        vi.mocked(mongoSessionRun).mockReset();
      }
      await clearChatItemCollection({ appId });
      await clearChatCollection({ appId });
    }
  });
});
