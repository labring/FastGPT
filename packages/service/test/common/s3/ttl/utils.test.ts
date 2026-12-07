import { afterEach, describe, expect, it, vi } from 'vitest';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { S3Buckets } from '../../../../common/s3/config/constants';

const { s3TtlRepoOverrides, flushS3TtlRecordsMock } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<
      Pick<
        S3TtlRepository,
        | 'create'
        | 'createBatchKeys'
        | 'createPrefix'
        | 'createPrefixes'
        | 'extendExpirationUpsert'
        | 'expireNowUpsert'
        | 'findPendingKeys'
        | 'deleteByKey'
        | 'deleteByKeys'
      >
    >;
    flushS3TtlRecordsMock: ReturnType<typeof vi.fn>;
  } => ({ s3TtlRepoOverrides: {}, flushS3TtlRecordsMock: vi.fn().mockResolvedValue(undefined) })
);

vi.mock('../../../../common/s3/lifecycle/dispatcher', () => ({
  flushS3TtlRecords: flushS3TtlRecordsMock
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'S3TtlRepository',
    overrides: s3TtlRepoOverrides
  });
});

vi.resetModules();

const { connectionMongo } = await import('../../../../common/mongo');
const { DbConfigurationError } = await import('@fastgpt/dal/db/errors');
const { createManagedDbSession } = await import('@fastgpt/dal/db/transaction');
const { findPendingS3TTLKeys, registerS3TTL, removeS3TTL, scheduleS3Deletion } =
  await import('../../../../common/s3/utils');

describe('s3 TTL utils wrappers', () => {
  afterEach(() => {
    resetDalRepoOverrides(s3TtlRepoOverrides);
    flushS3TtlRecordsMock.mockClear();
    vi.restoreAllMocks();
  });

  it('delegates registerS3TTL, findPendingS3TTLKeys, and removeS3TTL and rejects conflicting session and tx', async () => {
    const expiredTime = new Date('2026-01-01T00:00:00.000Z');
    const createSpy = vi.fn<S3TtlRepository['create']>().mockResolvedValue({
      _id: '65f000000000000000000001',
      bucketName: S3Buckets.private,
      minioKey: 'k1',
      expiredTime
    });
    const pendingSpy = vi.fn<S3TtlRepository['findPendingKeys']>().mockResolvedValue(['k1']);
    const deleteKeySpy = vi.fn<S3TtlRepository['deleteByKey']>().mockResolvedValue(1);
    const deleteKeysSpy = vi.fn<S3TtlRepository['deleteByKeys']>().mockResolvedValue(2);
    s3TtlRepoOverrides.create = createSpy;
    s3TtlRepoOverrides.findPendingKeys = pendingSpy;
    s3TtlRepoOverrides.deleteByKey = deleteKeySpy;
    s3TtlRepoOverrides.deleteByKeys = deleteKeysSpy;

    const nativeA = await connectionMongo.startSession();
    const nativeB = await connectionMongo.startSession();
    const managedA = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: nativeA
    });
    const txA = managedA.session;

    try {
      await registerS3TTL({ key: 'k1', bucketName: 'private', expiredTime, tx: txA });
      expect(createSpy).toHaveBeenCalledWith({
        bucketName: S3Buckets.private,
        minioKey: 'k1',
        expiredTime,
        tx: txA
      });

      await expect(
        findPendingS3TTLKeys({ keys: ['k1'], bucketName: 'private', tx: txA })
      ).resolves.toEqual(['k1']);
      expect(pendingSpy).toHaveBeenCalledWith({
        bucketName: S3Buckets.private,
        keys: ['k1'],
        tx: txA
      });

      expect(removeS3TTL({ key: '', bucketName: 'private' })).toBeUndefined();

      await expect(
        removeS3TTL({ key: 'k1', bucketName: 'private', session: nativeA, tx: txA })
      ).resolves.toEqual({ deletedCount: 1 });
      expect(deleteKeySpy).toHaveBeenCalledWith({
        bucketName: S3Buckets.private,
        minioKey: 'k1',
        tx: txA
      });

      await expect(
        removeS3TTL({ key: ['k1', 'k2'], bucketName: 'private', session: nativeA })
      ).resolves.toEqual({ deletedCount: 2 });
      expect(deleteKeysSpy).toHaveBeenCalledTimes(1);

      expect(() =>
        removeS3TTL({ key: 'k1', bucketName: 'private', session: nativeB, tx: txA })
      ).toThrow(DbConfigurationError);
      expect(() =>
        removeS3TTL({ key: '', bucketName: 'private', session: nativeB, tx: txA })
      ).toThrow(DbConfigurationError);
    } finally {
      managedA.dispose();
      await nativeA.endSession();
      await nativeB.endSession();
    }
  });

  it('supports orthogonal key/keys/prefix x delayed/immediate deletion and flushes via afterCommit only on delayMs=0', async () => {
    const expiredTime = new Date('2026-01-01T00:00:00.000Z');
    const extendSpy = vi.fn<S3TtlRepository['extendExpirationUpsert']>().mockResolvedValue();
    const expireNowSpy = vi.fn<S3TtlRepository['expireNowUpsert']>().mockResolvedValue({
      _id: '65f000000000000000000010',
      bucketName: S3Buckets.private,
      minioKey: 'dataset/d1/single.txt',
      expiredTime
    });
    const batchSpy = vi.fn<S3TtlRepository['createBatchKeys']>().mockResolvedValue([
      {
        _id: '65f000000000000000000011',
        bucketName: S3Buckets.private,
        keys: ['dataset/d1/a.txt'],
        expiredTime
      }
    ]);
    const prefixSpy = vi.fn<S3TtlRepository['createPrefix']>().mockResolvedValue({
      _id: '65f000000000000000000012',
      bucketName: S3Buckets.private,
      prefixKey: 'dataset/d1/',
      expiredTime
    });
    const prefixesSpy = vi
      .fn<S3TtlRepository['createPrefixes']>()
      .mockImplementation(async ({ prefixKeys }) =>
        prefixKeys.map((prefixKey, idx) => ({
          _id: `65f00000000000000000002${idx}`,
          bucketName: S3Buckets.private,
          prefixKey,
          expiredTime
        }))
      );
    s3TtlRepoOverrides.extendExpirationUpsert = extendSpy;
    s3TtlRepoOverrides.expireNowUpsert = expireNowSpy;
    s3TtlRepoOverrides.createBatchKeys = batchSpy;
    s3TtlRepoOverrides.createPrefix = prefixSpy;
    s3TtlRepoOverrides.createPrefixes = prefixesSpy;

    const nativeSession = await connectionMongo.startSession();
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: nativeSession
    });

    try {
      // 1. Delayed single key -> extendExpirationUpsert, no immediate flush
      await scheduleS3Deletion({
        bucketName: 'private',
        key: 'dataset/d1/delayed.txt',
        delayMs: 60_000,
        tx: managed.session
      });
      expect(extendSpy).toHaveBeenCalledOnce();
      expect(flushS3TtlRecordsMock).not.toHaveBeenCalled();

      // 2. Immediate single/batch/prefix/prefixes inside tx -> queued on afterCommit, not flushed before commit
      await scheduleS3Deletion({
        bucketName: 'private',
        key: 'dataset/d1/single.txt',
        delayMs: 0,
        tx: managed.session
      });
      await scheduleS3Deletion({
        bucketName: 'private',
        keys: ['dataset/d1/a.txt'],
        delayMs: 0,
        tx: managed.session
      });
      await scheduleS3Deletion({
        bucketName: 'private',
        prefix: 'dataset/d1/',
        delayMs: 0,
        tx: managed.session
      });
      await scheduleS3Deletion({
        bucketName: 'private',
        prefixes: ['dataset/d2/', 'dataset/d3/'],
        delayMs: 0,
        tx: managed.session
      });
      expect(flushS3TtlRecordsMock).not.toHaveBeenCalled();

      // 3. Empty key / keys / prefixes produce no immediate flush
      batchSpy.mockResolvedValueOnce([]);
      await scheduleS3Deletion({ bucketName: 'private', key: '', delayMs: 0, tx: managed.session });
      await scheduleS3Deletion({
        bucketName: 'private',
        keys: [],
        delayMs: 0,
        tx: managed.session
      });
      await scheduleS3Deletion({
        bucketName: 'private',
        prefixes: [],
        delayMs: 0,
        tx: managed.session
      });

      // 4. Commit runs all 4 registered afterCommit callbacks
      await managed.flushAfterCommit();
      expect(flushS3TtlRecordsMock).toHaveBeenCalledTimes(4);

      // 5. Immediate outside tx -> flushes directly
      flushS3TtlRecordsMock.mockClear();
      await scheduleS3Deletion({
        bucketName: 'private',
        prefix: 'dataset/d1/',
        delayMs: 0
      });
      expect(flushS3TtlRecordsMock).toHaveBeenCalledOnce();

      // 6. Negative delayMs rejected
      await expect(
        scheduleS3Deletion({ bucketName: 'private', key: 'k', delayMs: -1 })
      ).rejects.toThrow(/Invalid delayMs/);
    } finally {
      managed.dispose();
      await nativeSession.endSession();
    }
  });
});
