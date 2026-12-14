import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { s3FileDeleteMQService } from '@fastgpt/dal/redis/bullmq';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import {
  clearSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';

const { S3BaseBucket } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/buckets/base')
>('@fastgpt/service/common/s3/buckets/base');
const { clearExpiredMinioFiles } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/lifecycle/cleanup')
>('@fastgpt/service/common/s3/lifecycle/cleanup');
const { flushS3TtlRecords } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/lifecycle/dispatcher')
>('@fastgpt/service/common/s3/lifecycle/dispatcher');

const { executeS3DeleteJob } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/queue/delete')
>('@fastgpt/service/common/s3/queue/delete');

const bucketName = 'fastgpt-private';
const fileKey = 'dataset/team-1/expired-file.bin';

const createExpiredTtl = async (multipart?: { uploadId: string }) =>
  injectRepo(S3TtlRepoToken).create({
    bucketName,
    minioKey: fileKey,
    expiredTime: new Date(Date.now() - 1000),
    ...(multipart ? { multipart } : {})
  });

const findTtlById = (id: string) =>
  connectionMongo.connection.db!.collection('s3_ttls').findOne({ _id: new Types.ObjectId(id) });

const findTtlByKey = ({ bucketName, minioKey }: { bucketName: string; minioKey: string }) =>
  connectionMongo.connection.db!.collection('s3_ttls').find({ bucketName, minioKey }).toArray();

describe('S3 TTL cleanup', () => {
  let originalS3BucketMap: typeof global.s3BucketMap;

  beforeEach(() => {
    originalS3BucketMap = global.s3BucketMap;
  });

  afterEach(async () => {
    global.s3BucketMap = originalS3BucketMap;
    await clearSystemInstanceConfigCollection();
    vi.restoreAllMocks();
  });

  it('aborts expired Multipart parts and removes only the TTL record', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const upload = await storage.createMultipartUpload({ key: fileKey });
    await storage.uploadMultipartPart({
      key: fileKey,
      uploadId: upload.uploadId,
      partNumber: 1,
      body: Buffer.from('partial'),
      contentLength: 7
    });
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await createExpiredTtl({ uploadId: upload.uploadId });
    global.s3BucketMap = { [bucketName]: bucket };

    await clearExpiredMinioFiles();

    expect(storage.abortMultipartUpload).toHaveBeenCalledWith({
      key: fileKey,
      uploadId: upload.uploadId
    });
    expect(storage.__multipartUploads.size).toBe(0);
    expect(addDeleteJob).not.toHaveBeenCalled();
    expect(await findTtlByKey({ minioKey: fileKey, bucketName })).toHaveLength(0);
  });

  it('removes an expired Multipart TTL after provider-side cleanup already ran', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    const uploadId = 'provider-cleaned-upload';
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce({ name: 'NoSuchUpload' });
    await createExpiredTtl({ uploadId });
    global.s3BucketMap = { [bucketName]: bucket };

    await clearExpiredMinioFiles();

    expect(storage.abortMultipartUpload).toHaveBeenCalledWith({
      key: fileKey,
      uploadId
    });
    expect(addDeleteJob).not.toHaveBeenCalled();
    expect(await findTtlByKey({ minioKey: fileKey, bucketName })).toHaveLength(0);
  });

  it.each([true, false])(
    'keeps TTL while the bucket is unavailable (Multipart: %s)',
    async (multipart) => {
      await createExpiredTtl(multipart ? { uploadId: 'retry-later-upload' } : undefined);
      global.s3BucketMap = {};

      await clearExpiredMinioFiles();

      expect(await findTtlByKey({ minioKey: fileKey, bucketName })).toHaveLength(1);
    }
  );

  it('requeues a lost job and keeps the claim through partial S3 failure until worker success', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    global.s3BucketMap = { [bucketName]: new S3BaseBucket(storage, undefined) };
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    const record = await createExpiredTtl();
    const job = { bucketName, key: fileKey, ttlId: record._id };

    await clearExpiredMinioFiles();
    expect(await findTtlById(record._id)).toMatchObject({ deleting: true });
    expect(enqueue).toHaveBeenCalledWith(job);

    // Redis 丢失第一次投递，下一轮扫描仍能找到同一登记。
    enqueue.mockClear();
    await clearExpiredMinioFiles();
    expect(enqueue).toHaveBeenCalledWith(job);
    vi.spyOn(storage, 'deleteObjectsByMultiKeys').mockResolvedValueOnce({
      bucket: bucketName,
      keys: [fileKey]
    });
    await expect(executeS3DeleteJob(job)).rejects.toThrow('Failed to delete 1 S3 object');
    expect(await findTtlById(record._id)).toMatchObject({ deleting: true });

    await executeS3DeleteJob(job);
    expect(await findTtlById(record._id)).toBeNull();
  });

  it('keeps batch and prefix records until their respective workers finish', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    global.s3BucketMap = { [bucketName]: bucket };

    const repo = injectRepo(S3TtlRepoToken);
    const past = new Date(Date.now() - 1000);
    const [batchRecord] = await repo.createBatchKeys({
      bucketName,
      keys: ['dataset/ds1/a.txt', 'dataset/ds1/b.txt'],
      expiredTime: past
    });
    const prefixRecord = await repo.createPrefix({
      bucketName,
      prefixKey: 'dataset/ds1/',
      expiredTime: past
    });

    await clearExpiredMinioFiles();

    expect(addDeleteJob).toHaveBeenCalledWith({
      bucketName,
      keys: ['dataset/ds1/a.txt', 'dataset/ds1/b.txt'],
      ttlId: batchRecord._id
    });
    expect(addDeleteJob).toHaveBeenCalledWith({
      bucketName,
      ttlId: prefixRecord._id,
      prefix: 'dataset/ds1/'
    });
    expect(await findTtlById(batchRecord._id)).toBeTruthy();
    expect(await findTtlById(prefixRecord._id)).toBeTruthy();
    for (const [job] of addDeleteJob.mock.calls) await executeS3DeleteJob(job);
    expect(await findTtlById(batchRecord._id)).toBeNull();
    expect(await findTtlById(prefixRecord._id)).toBeNull();
  });

  it('flushes only the provided outbox records without scanning other expired rows, retaining failed records for cron', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    global.s3BucketMap = { [bucketName]: bucket };

    const repo = injectRepo(S3TtlRepoToken);
    const past = new Date(Date.now() - 1000);
    const unrelated = await repo.create({
      bucketName,
      minioKey: 'dataset/ds1/unrelated.txt',
      expiredTime: past
    });
    const oldKey = 'chat/app/a1/u1/c1/old.png';
    const newKey = 'chat/app/a1/u1/c1/new.png';
    storage.__putObject(oldKey, {
      body: Buffer.from('old'),
      lastModified: new Date(past.getTime() - 5000)
    });
    storage.__putObject(newKey, { body: Buffer.from('new'), lastModified: past });
    const targetPrefix = await repo.createPrefix({
      bucketName,
      prefixKey: 'chat/app/a1/u1/c1/',
      expiredTime: past
    });

    const addDeleteJob = vi
      .spyOn(s3FileDeleteMQService, 'addJob')
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce(undefined);

    // 首次冲刷队列失败：不抛错、保留记录且不扫描无关记录
    await expect(flushS3TtlRecords([targetPrefix])).resolves.toBeUndefined();
    expect(addDeleteJob).toHaveBeenCalledTimes(1);
    expect(await findTtlById(targetPrefix._id)).toBeTruthy();
    expect(await findTtlById(unrelated._id)).toBeTruthy();

    // 再次冲刷成功：精准投递并等待 Worker 确认，仍不触碰无关记录
    await flushS3TtlRecords([targetPrefix]);
    expect(addDeleteJob).toHaveBeenCalledTimes(2);
    expect(addDeleteJob).toHaveBeenLastCalledWith({
      bucketName,
      ttlId: targetPrefix._id,
      keys: [oldKey]
    });
    expect(await findTtlById(targetPrefix._id)).toBeTruthy();
    // 已经在旧版 MQ 中的前缀任务也不能误删同秒写入的新文件。
    await executeS3DeleteJob({ bucketName, prefix: 'chat/app/a1/u1/c1/' }, past.getTime());
    expect(await storage.checkObjectExists({ key: oldKey })).toMatchObject({ exists: false });
    expect(await storage.checkObjectExists({ key: newKey })).toMatchObject({ exists: true });
    expect(await findTtlById(unrelated._id)).toBeTruthy();
  });

  it('keeps an expired avatar TTL when the latest site config references it', async () => {
    const avatarKey = 'avatar/team-1/referenced.png';
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { favicon: `${imageBaseUrl}${avatarKey}` },
      updatedBy: { actor: 'system' }
    });

    const storage = createVitestStorageMock({ vi, bucketName: S3Buckets.public });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await injectRepo(S3TtlRepoToken).create({
      bucketName: S3Buckets.public,
      minioKey: avatarKey,
      expiredTime: new Date(Date.now() - 1000)
    });
    global.s3BucketMap = { [S3Buckets.public]: bucket };

    await clearExpiredMinioFiles();

    expect(addDeleteJob).not.toHaveBeenCalled();
    expect(await findTtlByKey({ minioKey: avatarKey, bucketName: S3Buckets.public })).toHaveLength(
      0
    );
  });

  it('submits an expired avatar when the latest site config no longer references it', async () => {
    const avatarKey = 'avatar/team-1/unreferenced.png';
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { favicon: `${imageBaseUrl}avatar/team-1/other.png` },
      updatedBy: { actor: 'system' }
    });

    const storage = createVitestStorageMock({ vi, bucketName: S3Buckets.public });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    await injectRepo(S3TtlRepoToken).create({
      bucketName: S3Buckets.public,
      minioKey: avatarKey,
      expiredTime: new Date(Date.now() - 1000)
    });
    global.s3BucketMap = { [S3Buckets.public]: bucket };

    await clearExpiredMinioFiles();

    expect(addDeleteJob).toHaveBeenCalledWith({
      bucketName: S3Buckets.public,
      key: avatarKey,
      ttlId: expect.any(String)
    });
  });

  it('retains TTL after retrying a failed submission', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const record = await createExpiredTtl();
    global.s3BucketMap = { [bucketName]: bucket };
    const enqueue = vi.spyOn(s3FileDeleteMQService, 'addJob').mockImplementation(async () => {
      expect(await findTtlById(record._id)).toBeTruthy();
      throw new Error('queue offline');
    });
    await clearExpiredMinioFiles();
    expect(await findTtlById(record._id)).toBeTruthy();
    enqueue.mockImplementation(async () => {
      expect(await findTtlById(record._id)).toBeTruthy();
    });
    await clearExpiredMinioFiles();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(await findTtlById(record._id)).toMatchObject({ deleting: true });
    expect(storage.deleteObjectsByMultiKeys).not.toHaveBeenCalled();
  });

  it('rejects a Multipart TTL without an uploadId on write, and retains corrupt legacy rows on cleanup failure', async () => {
    await expect(
      injectRepo(S3TtlRepoToken).create({
        bucketName,
        minioKey: fileKey,
        expiredTime: new Date(Date.now() - 1000),
        multipart: { uploadId: '   ' }
      })
    ).rejects.toThrow();

    // 模拟历史存量缺失 uploadId 的异常 multipart 记录：读取不被静默丢弃，清理显式报错保留等待人工排查，且不阻断同批正常记录清理
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    global.s3BucketMap = { [bucketName]: bucket };

    const corruptId = new Types.ObjectId();
    await connectionMongo.connection.db!.collection('s3_ttls').insertOne({
      _id: corruptId,
      bucketName,
      minioKey: 'dataset/team-1/corrupt-multipart.bin',
      expiredTime: new Date(Date.now() - 2000),
      multipart: { uploadId: '   ' }
    });
    const validRecord = await createExpiredTtl();

    await clearExpiredMinioFiles();

    expect(addDeleteJob).toHaveBeenCalledWith({ bucketName, key: fileKey, ttlId: validRecord._id });
    expect(await findTtlById(validRecord._id)).toMatchObject({ deleting: true });
    expect(await findTtlById(String(corruptId))).toBeTruthy();
  });

  it('continues past a full page of unparseable rows via nextCursor to clean valid expired rows behind them', async () => {
    const storage = createVitestStorageMock({ vi, bucketName });
    const bucket = new S3BaseBucket(storage, undefined);
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);
    global.s3BucketMap = { [bucketName]: bucket };

    const col = connectionMongo.connection.db!.collection('s3_ttls');
    const baseMs = Date.now() - 120_000;
    // 500 条缺 minioKey 的坏行占满首轮 defaultLimit=500，紧随其后的正常过期记录应仍被续页清理。
    await col.insertMany(
      Array.from({ length: 500 }, (_, i) => ({
        _id: new Types.ObjectId(),
        bucketName,
        expiredTime: new Date(baseMs + i)
      }))
    );
    const validAfterCorruptPage = await injectRepo(S3TtlRepoToken).create({
      bucketName,
      minioKey: 'dataset/team-1/after-corrupt-page.bin',
      expiredTime: new Date(baseMs + 10_000)
    });

    await clearExpiredMinioFiles();

    expect(addDeleteJob).toHaveBeenCalledWith({
      bucketName,
      ttlId: validAfterCorruptPage._id,
      key: 'dataset/team-1/after-corrupt-page.bin'
    });
    expect(await findTtlById(validAfterCorruptPage._id)).toMatchObject({ deleting: true });
  });
});
