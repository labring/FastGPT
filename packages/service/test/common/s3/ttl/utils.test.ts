import { afterEach, describe, expect, it, vi } from 'vitest';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { S3Buckets } from '../../../../common/s3/config/constants';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<
      Pick<S3TtlRepository, 'create' | 'findPendingKeys' | 'deleteByKey' | 'deleteByKeys'>
    >;
  } => ({ s3TtlRepoOverrides: {} })
);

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
const { findPendingS3TTLKeys, registerS3TTL, removeS3TTL } =
  await import('../../../../common/s3/utils');

describe('s3 TTL utils wrappers', () => {
  afterEach(() => {
    resetDalRepoOverrides(s3TtlRepoOverrides);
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
});
