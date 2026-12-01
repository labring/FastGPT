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
  const findByAliasKeysWithServerTime = vi.fn<
    S3DownloadAliasRepository['findByAliasKeysWithServerTime']
  >(async () => ({ items: [], serverTime: new Date('2026-11-30T10:00:00.000Z') }));
  const findByObject = vi.fn<S3DownloadAliasRepository['findByObject']>(async () => []);
  const create = vi.fn<S3DownloadAliasRepository['create']>(async ({ data }) =>
    createSampleDTO({
      _id: createEntityId(),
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
        _id: createEntityId(),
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
    findByAliasKeysWithServerTime,
    findByObject,
    create,
    createMany,
    touchLeases,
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
    findByAliasKeysWithServerTime,
    findByObject,
    create,
    createMany,
    touchLeases,
    disableByAliasId,
    deleteByObject,
    deleteByObjects,
    deleteExpiredBefore
  };
};

describe('S3DownloadAliasService (DI unit tests)', () => {
  it('enforces server-clock onlyActive on all read methods, forwards tx, and short-circuits empty keys', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo
    });

    const sample = createSampleDTO();
    mocks.findByAliasId.mockResolvedValueOnce(sample);
    mocks.findByAliasKey.mockResolvedValueOnce(sample);
    mocks.findByAliasKeys.mockResolvedValueOnce([sample]);
    mocks.findByObject.mockResolvedValueOnce([sample]);

    expect(await service.findByAliasId({ aliasId: 'alias-id-1', tx: fakeTx })).toBe(sample);
    expect(mocks.findByAliasId).toHaveBeenCalledWith({
      aliasId: 'alias-id-1',
      onlyActive: true,
      tx: fakeTx
    });

    expect(await service.findByAliasKey({ aliasKey: sample.aliasKey, tx: fakeTx })).toBe(sample);
    expect(mocks.findByAliasKey).toHaveBeenCalledWith({
      aliasKey: sample.aliasKey,
      onlyActive: true,
      tx: fakeTx
    });

    expect(await service.findByAliasKeys({ aliasKeys: [], tx: fakeTx })).toEqual([]);
    expect(mocks.findByAliasKeys).not.toHaveBeenCalled();

    expect(await service.findByAliasKeys({ aliasKeys: [sample.aliasKey], tx: fakeTx })).toEqual([
      sample
    ]);
    expect(mocks.findByAliasKeys).toHaveBeenCalledWith({
      aliasKeys: [sample.aliasKey],
      onlyActive: true,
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
      onlyActive: true,
      tx: fakeTx
    });
  });

  it('delegates server-clock preemptExpired on create and createMany without stamping host clock', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitCreateTime = new Date('2026-11-30T08:00:00.000Z');
    const purgeAt = new Date('2026-12-01T12:00:00.000Z');
    const fakeTx = createTestDbSession();
    const service = new S3DownloadAliasService({
      s3DownloadAliasRepo: mocks.repo
    });

    const createData = {
      aliasId: 'alias-1',
      aliasKey: 'k1'.padEnd(64, '0'),
      bucketName: 'fastgpt-private',
      objectKey: 'chat/a.txt',
      lastIssuedAt: fixedNow,
      purgeAt
    };
    const created = await service.create({
      data: createData,
      tx: fakeTx
    });
    expect(created.aliasId).toBe('alias-1');
    expect(mocks.create).toHaveBeenCalledWith({
      data: createData,
      preemptExpired: true,
      tx: fakeTx
    });

    expect(await service.createMany({ items: [], tx: fakeTx })).toEqual([]);
    expect(mocks.createMany).not.toHaveBeenCalled();

    const batchItems = [
      {
        aliasId: 'alias-2',
        aliasKey: 'k2'.padEnd(64, '0'),
        bucketName: 'fastgpt-private',
        objectKey: 'chat/b.txt',
        createTime: explicitCreateTime,
        lastIssuedAt: fixedNow,
        purgeAt
      }
    ];
    await service.createMany({
      items: batchItems,
      tx: fakeTx
    });
    expect(mocks.createMany).toHaveBeenCalledWith({
      items: batchItems,
      preemptExpired: true,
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
      s3DownloadAliasRepo: mocks.repo
    });

    await service.touchLeases({ items: [], tx: fakeTx });
    expect(mocks.touchLeases).not.toHaveBeenCalled();

    const leaseItems = [{ aliasId: 'alias-1', purgeAt, lastIssuedAt: fixedNow }];
    await service.touchLeases({ items: leaseItems, tx: fakeTx });
    expect(mocks.touchLeases).toHaveBeenCalledWith({ items: leaseItems, tx: fakeTx });

    expect(await service.disableByAliasId({ aliasId: 'alias-1', tx: fakeTx })).toBe(true);
    expect(mocks.disableByAliasId).toHaveBeenCalledWith({
      aliasId: 'alias-1',
      disabledAt: undefined,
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
      before: undefined,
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
      s3DownloadAliasRepo: mocks.repo
    });
    const store = createS3DownloadAliasStore(service);

    const dtoWithMeta = createSampleDTO({
      filename: 'report.pdf',
      responseContentType: 'application/pdf'
    });
    const serverNow = new Date('2026-11-30T12:00:00.000Z');
    mocks.findByAliasKeys.mockResolvedValueOnce([dtoWithMeta]);
    mocks.findByAliasKeysWithServerTime.mockResolvedValueOnce({
      items: [dtoWithMeta],
      serverTime: serverNow
    });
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

    const withNow = await store.findByAliasKeysWithNow?.([dtoWithMeta.aliasKey]);
    expect(withNow).toEqual({
      records: byKeys,
      now: serverNow
    });
    expect(mocks.findByAliasKeysWithServerTime).toHaveBeenCalledWith({
      aliasKeys: [dtoWithMeta.aliasKey],
      onlyActive: true,
      tx: undefined
    });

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
