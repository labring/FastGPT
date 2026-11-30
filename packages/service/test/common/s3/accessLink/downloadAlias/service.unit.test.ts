import { describe, expect, it, vi } from 'vitest';
import { S3AccessLinkErrCode, S3AccessLinkError } from '@fastgpt-sdk/storage';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
  type S3DownloadAliasDomainDTO,
  type S3DownloadAliasRepository
} from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import { S3DownloadAliasService } from '@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService';
import { createS3DownloadAliasStore } from '@fastgpt/service/common/s3/accessLink/downloadAlias/store';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createSampleDTO = (
  overrides: Partial<S3DownloadAliasDomainDTO> = {}
): S3DownloadAliasDomainDTO => {
  const baseTime = new Date('2026-11-30T10:00:00.000Z');
  return {
    _id: createEntityId(),
    aliasId: 'alias-id-1',
    aliasKey: 'a'.repeat(64),
    bucketName: 'fastgpt-private',
    objectKey: 'dataset/team-1/doc.pdf',
    createTime: baseTime,
    updateTime: baseTime,
    lastIssuedAt: baseTime,
    purgeAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides
  };
};

const createMockRepo = () => {
  const findById = vi.fn<S3DownloadAliasRepository['findById']>(async () => null);
  const findByAliasId = vi.fn<S3DownloadAliasRepository['findByAliasId']>(async () => null);
  const findByAliasKey = vi.fn<S3DownloadAliasRepository['findByAliasKey']>(async () => null);
  const findByAliasKeys = vi.fn<S3DownloadAliasRepository['findByAliasKeys']>(async () => []);
  const findByObject = vi.fn<S3DownloadAliasRepository['findByObject']>(async () => []);
  const create = vi.fn<S3DownloadAliasRepository['create']>(async ({ data }) =>
    createSampleDTO({
      _id: data._id ?? createEntityId(),
      aliasId: data.aliasId,
      aliasKey: data.aliasKey,
      bucketName: data.bucketName,
      objectKey: data.objectKey,
      filename: data.filename,
      responseContentType: data.responseContentType,
      createTime: data.createTime ?? new Date(),
      updateTime: data.updateTime ?? new Date(),
      lastIssuedAt: data.lastIssuedAt,
      purgeAt: data.purgeAt,
      disabledAt: data.disabledAt
    })
  );
  const createMany = vi.fn<S3DownloadAliasRepository['createMany']>(async ({ items }) =>
    items.map((data) =>
      createSampleDTO({
        _id: data._id ?? createEntityId(),
        aliasId: data.aliasId,
        aliasKey: data.aliasKey,
        bucketName: data.bucketName,
        objectKey: data.objectKey,
        filename: data.filename,
        responseContentType: data.responseContentType,
        createTime: data.createTime ?? new Date(),
        updateTime: data.updateTime ?? new Date(),
        lastIssuedAt: data.lastIssuedAt,
        purgeAt: data.purgeAt,
        disabledAt: data.disabledAt
      })
    )
  );
  const touchLeases = vi.fn<S3DownloadAliasRepository['touchLeases']>(async () => undefined);
  const touchPurgeAtByAliasKey = vi.fn<S3DownloadAliasRepository['touchPurgeAtByAliasKey']>(
    async () => true
  );
  const disableByAliasId = vi.fn<S3DownloadAliasRepository['disableByAliasId']>(async () => true);
  const deleteByObject = vi.fn<S3DownloadAliasRepository['deleteByObject']>(async () => 0);
  const deleteByObjects = vi.fn<S3DownloadAliasRepository['deleteByObjects']>(async () => 0);
  const deleteExpiredBefore = vi.fn<S3DownloadAliasRepository['deleteExpiredBefore']>(
    async () => 0
  );

  const repo: S3DownloadAliasRepository = {
    findById,
    findByAliasId,
    findByAliasKey,
    findByAliasKeys,
    findByObject,
    create,
    createMany,
    touchLeases,
    touchPurgeAtByAliasKey,
    disableByAliasId,
    deleteByObject,
    deleteByObjects,
    deleteExpiredBefore
  };

  return {
    repo,
    findById,
    findByAliasId,
    findByAliasKey,
    findByAliasKeys,
    findByObject,
    create,
    createMany,
    touchLeases,
    touchPurgeAtByAliasKey,
    disableByAliasId,
    deleteByObject,
    deleteByObjects,
    deleteExpiredBefore
  };
};

describe('S3DownloadAliasService (DI unit tests)', () => {
  it('enforces inline minPurgeAt on all read methods, forwards tx, and short-circuits empty keys', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo,
      now: () => fixedNow
    });

    const sample = createSampleDTO();
    mocks.findByAliasId.mockResolvedValueOnce(sample);
    mocks.findByAliasKey.mockResolvedValueOnce(sample);
    mocks.findByAliasKeys.mockResolvedValueOnce([sample]);
    mocks.findByObject.mockResolvedValueOnce([sample]);

    expect(await service.findByAliasId({ aliasId: 'alias-id-1', tx: fakeTx })).toBe(sample);
    expect(mocks.findByAliasId).toHaveBeenCalledWith({
      aliasId: 'alias-id-1',
      minPurgeAt: fixedNow,
      tx: fakeTx
    });

    expect(await service.findByAliasKey({ aliasKey: sample.aliasKey, tx: fakeTx })).toBe(sample);
    expect(mocks.findByAliasKey).toHaveBeenCalledWith({
      aliasKey: sample.aliasKey,
      minPurgeAt: fixedNow,
      tx: fakeTx
    });

    expect(await service.findByAliasKeys({ aliasKeys: [], tx: fakeTx })).toEqual([]);
    expect(mocks.findByAliasKeys).not.toHaveBeenCalled();

    expect(await service.findByAliasKeys({ aliasKeys: [sample.aliasKey], tx: fakeTx })).toEqual([
      sample
    ]);
    expect(mocks.findByAliasKeys).toHaveBeenCalledWith({
      aliasKeys: [sample.aliasKey],
      minPurgeAt: fixedNow,
      tx: fakeTx
    });

    expect(
      await service.findByObject({
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team-1/doc.pdf',
        tx: fakeTx
      })
    ).toEqual([sample]);
    expect(mocks.findByObject).toHaveBeenCalledWith({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team-1/doc.pdf',
      minPurgeAt: fixedNow,
      tx: fakeTx
    });
  });

  it('passes preemptExpiredBefore and clock-defaulted timestamps on create and createMany', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitCreateTime = new Date('2026-11-30T08:00:00.000Z');
    const purgeAt = new Date('2026-12-01T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo,
      now: () => fixedNow
    });

    const created = await service.create({
      data: {
        aliasId: 'alias-1',
        aliasKey: 'k1'.padEnd(64, '0'),
        bucketName: 'fastgpt-private',
        objectKey: 'chat/a.txt',
        lastIssuedAt: fixedNow,
        purgeAt
      },
      tx: fakeTx
    });
    expect(created.createTime).toEqual(fixedNow);
    expect(created.updateTime).toEqual(fixedNow);
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        aliasId: 'alias-1',
        aliasKey: 'k1'.padEnd(64, '0'),
        bucketName: 'fastgpt-private',
        objectKey: 'chat/a.txt',
        createTime: fixedNow,
        updateTime: fixedNow,
        lastIssuedAt: fixedNow,
        purgeAt
      },
      preemptExpiredBefore: fixedNow,
      tx: fakeTx
    });

    expect(await service.createMany({ items: [], tx: fakeTx })).toEqual([]);
    expect(mocks.createMany).not.toHaveBeenCalled();

    await service.createMany({
      items: [
        {
          aliasId: 'alias-2',
          aliasKey: 'k2'.padEnd(64, '0'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/b.txt',
          createTime: explicitCreateTime,
          lastIssuedAt: fixedNow,
          purgeAt
        }
      ],
      tx: fakeTx
    });
    expect(mocks.createMany).toHaveBeenCalledWith({
      items: [
        {
          aliasId: 'alias-2',
          aliasKey: 'k2'.padEnd(64, '0'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/b.txt',
          createTime: explicitCreateTime,
          updateTime: fixedNow,
          lastIssuedAt: fixedNow,
          purgeAt
        }
      ],
      preemptExpiredBefore: fixedNow,
      tx: fakeTx
    });
  });

  it('delegates lease updates, disabling, object deletions, and bounded expired cleanup', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitTime = new Date('2026-11-30T09:00:00.000Z');
    const purgeAt = new Date('2026-12-02T00:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo,
      now: () => fixedNow
    });

    await service.touchLeases({ items: [], tx: fakeTx });
    expect(mocks.touchLeases).not.toHaveBeenCalled();

    const leaseItems = [{ aliasId: 'alias-1', purgeAt, lastIssuedAt: fixedNow }];
    await service.touchLeases({ items: leaseItems, tx: fakeTx });
    expect(mocks.touchLeases).toHaveBeenCalledWith({ items: leaseItems, tx: fakeTx });

    expect(
      await service.touchPurgeAtByAliasKey({
        aliasKey: 'k1'.padEnd(64, '0'),
        purgeAt,
        tx: fakeTx
      })
    ).toBe(true);
    expect(mocks.touchPurgeAtByAliasKey).toHaveBeenCalledWith({
      aliasKey: 'k1'.padEnd(64, '0'),
      purgeAt,
      now: fixedNow,
      tx: fakeTx
    });

    await service.touchPurgeAtByAliasKey({
      aliasKey: 'k1'.padEnd(64, '0'),
      purgeAt,
      now: explicitTime
    });
    expect(mocks.touchPurgeAtByAliasKey).toHaveBeenLastCalledWith({
      aliasKey: 'k1'.padEnd(64, '0'),
      purgeAt,
      now: explicitTime,
      tx: undefined
    });

    expect(await service.disableByAliasId({ aliasId: 'alias-1', tx: fakeTx })).toBe(true);
    expect(mocks.disableByAliasId).toHaveBeenCalledWith({
      aliasId: 'alias-1',
      disabledAt: fixedNow,
      tx: fakeTx
    });

    mocks.deleteByObject.mockResolvedValueOnce(2);
    expect(
      await service.deleteByObject({
        bucketName: 'fastgpt-private',
        objectKey: 'chat/a.txt',
        tx: fakeTx
      })
    ).toBe(2);
    expect(mocks.deleteByObject).toHaveBeenCalledWith({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/a.txt',
      tx: fakeTx
    });

    expect(
      await service.deleteByObjects({
        bucketName: 'fastgpt-private',
        objectKeys: [],
        tx: fakeTx
      })
    ).toBe(0);
    expect(mocks.deleteByObjects).not.toHaveBeenCalled();

    mocks.deleteByObjects.mockResolvedValueOnce(3);
    expect(
      await service.deleteByObjects({
        bucketName: 'fastgpt-private',
        objectKeys: ['chat/a.txt', 'chat/b.txt'],
        tx: fakeTx
      })
    ).toBe(3);
    expect(mocks.deleteByObjects).toHaveBeenCalledWith({
      bucketName: 'fastgpt-private',
      objectKeys: ['chat/a.txt', 'chat/b.txt'],
      tx: fakeTx
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(10);
    expect(await service.deleteExpiredAliases({ tx: fakeTx })).toBe(10);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
      before: fixedNow,
      limit: DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
      tx: fakeTx
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(5);
    expect(await service.deleteExpiredAliases({ before: explicitTime, limit: 100 })).toBe(5);
    expect(mocks.deleteExpiredBefore).toHaveBeenLastCalledWith({
      before: explicitTime,
      limit: 100,
      tx: undefined
    });
  });

  it('adapts service DTOs to SDK S3DownloadAliasStore and maps DbUniqueConflictError to duplicateAliasKey', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo,
      now: () => fixedNow
    });
    const store = createS3DownloadAliasStore(service);

    const dtoWithMeta = createSampleDTO({
      filename: 'report.pdf',
      responseContentType: 'application/pdf'
    });
    mocks.findByAliasKeys.mockResolvedValueOnce([dtoWithMeta]);
    mocks.findByAliasId.mockResolvedValueOnce(dtoWithMeta);

    const byKeys = await store.findByAliasKeys([dtoWithMeta.aliasKey]);
    expect(byKeys).toEqual([
      {
        aliasId: dtoWithMeta.aliasId,
        aliasKey: dtoWithMeta.aliasKey,
        bucketName: dtoWithMeta.bucketName,
        objectKey: dtoWithMeta.objectKey,
        filename: 'report.pdf',
        responseContentType: 'application/pdf',
        createTime: dtoWithMeta.createTime,
        updateTime: dtoWithMeta.updateTime,
        lastIssuedAt: dtoWithMeta.lastIssuedAt,
        purgeAt: dtoWithMeta.purgeAt
      }
    ]);
    expect('_id' in byKeys[0]!).toBe(false);

    const byId = await store.findByAliasId(dtoWithMeta.aliasId);
    expect(byId).toEqual(byKeys[0]);
    expect(await store.findByAliasId('missing')).toBeNull();

    expect(await store.createMany([])).toEqual([]);

    mocks.createMany.mockRejectedValueOnce(
      new DbUniqueConflictError({ table: 's3_download_aliases' })
    );
    await expect(
      store.createMany([
        {
          aliasId: 'alias-dup',
          aliasKey: 'k'.repeat(64),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/dup.txt',
          lastIssuedAt: fixedNow,
          purgeAt: new Date('2026-12-01T00:00:00.000Z')
        }
      ])
    ).rejects.toSatisfy(
      (err) =>
        err instanceof S3AccessLinkError && err.code === S3AccessLinkErrCode.duplicateAliasKey
    );

    const unexpectedErr = new Error('transient network error');
    mocks.createMany.mockRejectedValueOnce(unexpectedErr);
    await expect(
      store.createMany([
        {
          aliasId: 'alias-err',
          aliasKey: 'e'.repeat(64),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/err.txt',
          lastIssuedAt: fixedNow,
          purgeAt: new Date('2026-12-01T00:00:00.000Z')
        }
      ])
    ).rejects.toBe(unexpectedErr);
  });
});
