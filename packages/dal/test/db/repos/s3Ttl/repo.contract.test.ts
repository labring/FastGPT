import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types, type Model } from 'mongoose';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '../../../../db/transaction';
import { injectRepo } from '../../../../db/container';
import { DbConfigurationError } from '../../../../db/errors';
import { inspectMongoIndexes } from '../../../../db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import { getDbRuntime } from '../../../../db/runtime';
import { S3TtlRepoToken } from '../../../../db/repos/s3Ttl/repo';
import {
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  S3TtlClaimedForDeletionError,
  S3TtlDomainSchema,
  type S3TtlDomainDTO,
  type S3TtlExpiredCursor,
  type S3TtlRepository
} from '../../../../db/repos/s3Ttl/repo.type';
import {
  S3TtlCollectionName,
  s3TtlMongoCollection,
  type S3TtlMongoDoc
} from '../../../../db/repos/s3Ttl/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [s3TtlMongoCollection]
});

describe.each(backends)('S3TtlRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;
  let repo: S3TtlRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(S3TtlRepoToken);
  });

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  const getMongoModel = () =>
    getDbRuntime('mongo').bindMongoModel<S3TtlMongoDoc, Model<S3TtlMongoDoc>>(s3TtlMongoCollection);

  const findS3TtlRowsByKey = ({ bucketName, minioKey }: { bucketName: string; minioKey: string }) =>
    getMongoModel().find({ bucketName, minioKey }).sort({ _id: 1 }).lean();

  it('creates plain and multipart TTL records and validates write bounds', async () => {
    const plain = await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'dataset/a/file.txt',
      expiredTime: new Date('2026-01-01T00:00:00.000Z')
    });
    expect(plain._id).toMatch(/^[a-f0-9]{24}$/);
    expect(plain).toMatchObject({
      bucketName: 'fastgpt-private',
      minioKey: 'dataset/a/file.txt',
      expiredTime: new Date('2026-01-01T00:00:00.000Z')
    });
    expect(plain.multipart).toBeUndefined();

    const multipart = await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'chat/b/large.bin',
      expiredTime: new Date('2026-01-01T01:00:00.000Z'),
      multipart: {
        uploadId: '  upload-123  ',
        objectMarker: '  marker-1  ',
        totalSize: 1024
      }
    });
    expect(multipart.multipart).toEqual({
      uploadId: 'upload-123',
      objectMarker: 'marker-1',
      totalSize: 1024
    });

    await expect(
      repo.create({
        bucketName: '',
        minioKey: 'k',
        expiredTime: new Date('2026-01-01T00:00:00.000Z')
      })
    ).rejects.toThrow();
    await expect(
      repo.create({
        bucketName: 'b',
        minioKey: '',
        expiredTime: new Date('2026-01-01T00:00:00.000Z')
      })
    ).rejects.toThrow();
    await expect(
      repo.create({
        bucketName: 'b',
        minioKey: 'k',
        expiredTime: new Date('2026-01-01T00:00:00.000Z'),
        multipart: { uploadId: '   ' }
      })
    ).rejects.toThrow();
    await expect(
      repo.create({
        bucketName: 'b',
        minioKey: 'k',
        expiredTime: new Date('2026-01-01T00:00:00.000Z'),
        multipart: { uploadId: 'u1', totalSize: 0 }
      })
    ).rejects.toThrow();
  });

  it('creates batch keys and prefix outbox records with chunking, safety validation, and mutual exclusivity', async () => {
    const expiredTime = new Date('2026-01-01T00:00:00.000Z');

    // Empty keys produce no rows
    expect(
      await repo.createBatchKeys({
        bucketName: 'fastgpt-private',
        keys: [''],
        expiredTime
      })
    ).toEqual([]);

    // Batch keys deduplicate and auto-chunk at S3_TTL_BATCH_KEYS_CHUNK_SIZE
    const totalKeys = S3_TTL_BATCH_KEYS_CHUNK_SIZE + 25;
    const rawKeys = [
      ...Array.from({ length: totalKeys }, (_, i) => `dataset/ds1/file-${i}.txt`),
      'dataset/ds1/file-0.txt',
      ''
    ];
    const batchRows = await repo.createBatchKeys({
      bucketName: 'fastgpt-private',
      keys: rawKeys,
      expiredTime
    });
    expect(batchRows).toHaveLength(2);
    expect(batchRows[0].keys).toHaveLength(S3_TTL_BATCH_KEYS_CHUNK_SIZE);
    expect(batchRows[1].keys).toHaveLength(25);
    expect(batchRows[0].minioKey).toBeUndefined();
    expect(batchRows[0].prefixKey).toBeUndefined();

    // Prefix outbox enforces trailing slash and >=2 valid segments
    const prefixRow = await repo.createPrefix({
      bucketName: 'fastgpt-private',
      prefixKey: 'dataset/ds1/',
      expiredTime
    });
    expect(prefixRow).toMatchObject({
      bucketName: 'fastgpt-private',
      prefixKey: 'dataset/ds1/',
      expiredTime
    });
    expect(prefixRow.minioKey).toBeUndefined();
    expect(prefixRow.keys).toBeUndefined();

    for (const invalidPrefix of [
      '',
      'dataset/ds1',
      '/dataset/ds1/',
      'dataset/',
      'dataset/../other/',
      'dataset/./other/',
      'dataset//ds1/'
    ]) {
      await expect(
        repo.createPrefix({
          bucketName: 'fastgpt-private',
          prefixKey: invalidPrefix,
          expiredTime
        })
      ).rejects.toThrow();
    }

    // Batch prefixes: empty array is no-op, duplicates collapse, invalid item rejects whole batch
    expect(
      await repo.createPrefixes({
        bucketName: 'fastgpt-private',
        prefixKeys: [],
        expiredTime
      })
    ).toEqual([]);
    const batchPrefixRows = await repo.createPrefixes({
      bucketName: 'fastgpt-private',
      prefixKeys: ['dataset/ds2/', 'dataset/ds3/', 'dataset/ds2/'],
      expiredTime
    });
    expect(batchPrefixRows).toHaveLength(2);
    expect(batchPrefixRows.map((row) => row.prefixKey)).toEqual(['dataset/ds2/', 'dataset/ds3/']);
    await expect(
      repo.createPrefixes({
        bucketName: 'fastgpt-private',
        prefixKeys: ['dataset/ds4/', 'invalid-no-slash'],
        expiredTime
      })
    ).rejects.toThrow();

    // findExpired returns mixed minioKey, keys, and prefixKey records cleanly
    const singleRow = await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'dataset/ds1/single.txt',
      expiredTime
    });
    const expired = await repo.findExpired({
      before: new Date('2026-01-02T00:00:00.000Z')
    });
    expect(expired.items).toHaveLength(6);
    expect(expired.items.find((item) => item._id === singleRow._id)?.minioKey).toBe(
      'dataset/ds1/single.txt'
    );
    expect(expired.items.find((item) => item._id === prefixRow._id)?.prefixKey).toBe(
      'dataset/ds1/'
    );
    expect(expired.items.find((item) => item._id === batchRows[0]._id)?.keys).toHaveLength(
      S3_TTL_BATCH_KEYS_CHUNK_SIZE
    );

    // Domain schema enforces strict 3-way mutual exclusivity and multipart->minioKey coupling
    const base = {
      _id: new Types.ObjectId().toHexString(),
      bucketName: 'fastgpt-private',
      expiredTime
    };
    expect(S3TtlDomainSchema.safeParse(base).success).toBe(false);
    expect(
      S3TtlDomainSchema.safeParse({ ...base, minioKey: 'a/b', prefixKey: 'a/b/' }).success
    ).toBe(false);
    expect(S3TtlDomainSchema.safeParse({ ...base, keys: ['a/b'], prefixKey: 'a/b/' }).success).toBe(
      false
    );
    expect(
      S3TtlDomainSchema.safeParse({
        ...base,
        prefixKey: 'a/b/',
        multipart: { uploadId: 'u1' }
      }).success
    ).toBe(false);
  });

  it('finds pending keys cleanly and deletes by id/key/keys/multipart', async () => {
    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const a1 = await repo.create({ bucketName: 'b1', minioKey: 'dup', expiredTime: t1 });
    await repo.create({ bucketName: 'b1', minioKey: 'dup', expiredTime: t1 });
    await repo.create({ bucketName: 'b1', minioKey: 'single', expiredTime: t1 });
    await repo.create({ bucketName: 'b2', minioKey: 'dup', expiredTime: t1 });

    const b1Dup = await findS3TtlRowsByKey({ bucketName: 'b1', minioKey: 'dup' });
    expect(b1Dup).toHaveLength(2);

    expect(
      await repo.findPendingKeys({
        bucketName: 'b1',
        keys: ['dup', 'dup', 'single', 'missing', '']
      })
    ).toEqual(expect.arrayContaining(['dup', 'single']));
    expect(await repo.findPendingKeys({ bucketName: 'b1', keys: ['dup', 'dup'] })).toEqual(['dup']);
    expect(await repo.findPendingKeys({ bucketName: 'b1', keys: [] })).toEqual([]);

    // deleteByKey matches deleteOne semantics (removes one record of b1/dup, preserving sibling)
    expect(await repo.deleteByKey({ bucketName: 'b1', minioKey: 'dup' })).toBe(1);
    expect(await findS3TtlRowsByKey({ bucketName: 'b1', minioKey: 'dup' })).toHaveLength(1);
    expect(await repo.deleteById({ id: a1._id })).toBe(0);
    expect(await repo.deleteById({ id: 'invalid-id' })).toBe(0);

    // Re-add dup and verify deleteByKeys removes all matching keys in batch (deleteMany semantics)
    await repo.create({ bucketName: 'b1', minioKey: 'dup', expiredTime: t1 });
    expect(await repo.deleteByKeys({ bucketName: 'b1', minioKeys: [] })).toBe(0);
    expect(await repo.deleteByKeys({ bucketName: 'b1', minioKeys: ['dup', 'single', 'dup'] })).toBe(
      3
    );
    expect(await repo.findPendingKeys({ bucketName: 'b1', keys: ['dup', 'single'] })).toEqual([]);
    // b2 bucket isolated
    expect(await repo.findPendingKeys({ bucketName: 'b2', keys: ['dup'] })).toEqual(['dup']);

    // claimForDeletion atomically claims a live record so deleteByKey/deleteByKeys reject it as conflict
    // (distinguished from permanent keys with no TTL which still return 0 idempotently),
    // stays idempotent for Cron retry after MQ failure, and returns false once promoted.
    const claimable = await repo.create({
      bucketName: 'b1',
      minioKey: 'claim-race',
      expiredTime: t1
    });
    const promotedFirst = await repo.create({
      bucketName: 'b1',
      minioKey: 'promote-first',
      expiredTime: t1
    });
    expect(await repo.claimForDeletion({ id: 'invalid-id' })).toBe(false);
    expect(await repo.claimForDeletion({ id: claimable._id })).toBe(true);
    // Already claimed: idempotent re-claim succeeds for retry, while promotion throws conflict error.
    expect(await repo.claimForDeletion({ id: claimable._id })).toBe(true);
    await expect(repo.deleteByKey({ bucketName: 'b1', minioKey: 'claim-race' })).rejects.toThrow(
      S3TtlClaimedForDeletionError
    );
    await expect(
      repo.deleteByKeys({ bucketName: 'b1', minioKeys: ['permanent-no-ttl', 'claim-race'] })
    ).rejects.toThrow(S3TtlClaimedForDeletionError);
    // Permanent keys without any TTL row still return 0 idempotently.
    expect(await repo.deleteByKey({ bucketName: 'b1', minioKey: 'permanent-no-ttl' })).toBe(0);
    expect(await repo.deleteByKeys({ bucketName: 'b1', minioKeys: ['permanent-no-ttl'] })).toBe(0);
    expect(await repo.deleteById({ id: claimable._id })).toBe(1);
    expect(await repo.claimForDeletion({ id: claimable._id })).toBe(false);

    // Promoted before claim: deleteByKey wins, then claimForDeletion sees 0 matches and returns false.
    expect(await repo.deleteByKey({ bucketName: 'b1', minioKey: 'promote-first' })).toBe(1);
    expect(await repo.claimForDeletion({ id: promotedFirst._id })).toBe(false);

    // deleteMultipartUpload deletes only exact (bucket, key, uploadId)
    await repo.create({
      bucketName: 'b1',
      minioKey: 'mp',
      expiredTime: t1,
      multipart: { uploadId: 'u-1' }
    });
    expect(
      await repo.deleteMultipartUpload({ bucketName: 'b1', minioKey: 'mp', uploadId: 'u-other' })
    ).toBe(0);
    expect(
      await repo.deleteMultipartUpload({ bucketName: 'b1', minioKey: 'mp', uploadId: 'u-1' })
    ).toBe(1);
  });

  it('chunks large findPendingKeys and deleteByKeys batches cleanly beyond DEFAULT_MONGO_INSERT_CHUNK_SIZE', async () => {
    const model = getMongoModel();
    const totalKeys = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 100;
    const expiredTime = new Date('2026-01-01T00:00:00.000Z');
    const targetKeys = Array.from({ length: totalKeys }, (_, i) => `chunk/key-${i}`);

    // Seed target keys (including a duplicate TTL row on key-0 and an isolated sibling bucket row)
    await model.collection.insertMany([
      ...targetKeys.map((minioKey) => ({
        _id: new Types.ObjectId(),
        bucketName: 'b-chunk',
        minioKey,
        expiredTime
      })),
      {
        _id: new Types.ObjectId(),
        bucketName: 'b-chunk',
        minioKey: targetKeys[0],
        expiredTime
      },
      {
        _id: new Types.ObjectId(),
        bucketName: 'b-other',
        minioKey: targetKeys[0],
        expiredTime
      }
    ]);

    const queryKeys = [...targetKeys, targetKeys[0], '', 'chunk/missing'];
    const findSpy = vi.spyOn(model, 'find');
    const pending = await repo.findPendingKeys({
      bucketName: 'b-chunk',
      keys: queryKeys
    });
    expect(findSpy).toHaveBeenCalledTimes(2);
    findSpy.mockRestore();
    expect(pending).toHaveLength(totalKeys);
    expect(new Set(pending)).toEqual(new Set(targetKeys));

    const deleteManySpy = vi.spyOn(model, 'deleteMany');
    const deleted = await repo.deleteByKeys({
      bucketName: 'b-chunk',
      minioKeys: queryKeys
    });
    expect(deleteManySpy).toHaveBeenCalledTimes(2);
    deleteManySpy.mockRestore();
    // Includes the extra duplicate row on targetKeys[0]
    expect(deleted).toBe(totalKeys + 1);

    expect(
      await repo.findPendingKeys({
        bucketName: 'b-chunk',
        keys: targetKeys
      })
    ).toEqual([]);
    expect(
      await repo.findPendingKeys({
        bucketName: 'b-other',
        keys: [targetKeys[0]]
      })
    ).toEqual([targetKeys[0]]);
  });

  it('extends expiration monotonically with $max upsert semantics', async () => {
    const t2 = new Date('2026-06-01T12:00:00.000Z');
    const t1 = new Date('2026-06-01T06:00:00.000Z');
    const t3 = new Date('2026-06-02T00:00:00.000Z');

    await repo.extendExpirationUpsert({
      bucketName: 'fastgpt-public',
      minioKey: 'avatar/1.png',
      expiredTime: t2
    });
    expect(
      (await findS3TtlRowsByKey({ bucketName: 'fastgpt-public', minioKey: 'avatar/1.png' }))[0]
        ?.expiredTime
    ).toEqual(t2);

    // Earlier expiration must NOT shrink existing expiredTime
    await repo.extendExpirationUpsert({
      bucketName: 'fastgpt-public',
      minioKey: 'avatar/1.png',
      expiredTime: t1
    });
    expect(
      (await findS3TtlRowsByKey({ bucketName: 'fastgpt-public', minioKey: 'avatar/1.png' }))[0]
        ?.expiredTime
    ).toEqual(t2);

    // Later expiration advances expiredTime
    await repo.extendExpirationUpsert({
      bucketName: 'fastgpt-public',
      minioKey: 'avatar/1.png',
      expiredTime: t3
    });
    const rows = await findS3TtlRowsByKey({
      bucketName: 'fastgpt-public',
      minioKey: 'avatar/1.png'
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].expiredTime).toEqual(t3);
  });

  it('atomically expires existing non-multipart TTL in-place via expireNowUpsert without duplicating rows or touching multipart rows', async () => {
    const bucketName = 'fastgpt-private';
    const key = 'temp/team-1/file.csv';
    const future = new Date('2026-06-01T02:00:00.000Z');
    const now = new Date('2026-06-01T01:00:00.000Z');

    const created = await repo.create({ bucketName, minioKey: key, expiredTime: future });
    const multipartDoc = await repo.create({
      bucketName,
      minioKey: key,
      expiredTime: future,
      multipart: { uploadId: 'u-separate' }
    });

    const expired = await repo.expireNowUpsert({ bucketName, minioKey: key, expiredTime: now });
    expect(expired._id).toBe(created._id);
    expect(expired.expiredTime).toEqual(now);
    expect(expired.multipart).toBeUndefined();

    const rows = await findS3TtlRowsByKey({ bucketName, minioKey: key });
    expect(rows).toHaveLength(2);
    const nonMultipartRows = rows.filter((row) => row.multipart === undefined);
    expect(nonMultipartRows).toHaveLength(1);
    expect(String(nonMultipartRows[0]._id)).toBe(created._id);
    const multipartRows = rows.filter((row) => row.multipart !== undefined);
    expect(multipartRows).toHaveLength(1);
    expect(String(multipartRows[0]._id)).toBe(multipartDoc._id);

    // Upsert inserts a new row when no non-multipart record exists yet
    const inserted = await repo.expireNowUpsert({
      bucketName,
      minioKey: 'temp/team-1/fresh.csv',
      expiredTime: now
    });
    expect(inserted.minioKey).toBe('temp/team-1/fresh.csv');
    expect(inserted.expiredTime).toEqual(now);
  });

  it('isolates object TTL deleteByKey, deleteByKeys, and extendExpirationUpsert from coexisting multipart abort rows', async () => {
    const bucketName = 'fastgpt-private';
    const key = 'sandbox/archive-v2/sb-1/gen-1.tar.zst';
    const t1 = new Date('2026-06-01T01:00:00.000Z');
    const t2 = new Date('2026-06-01T03:00:00.000Z');

    // 先插入 multipart abort 记录，再插入对象 TTL，确保即使 Mongo 按插入顺序扫描也不会误删 multipart 记录。
    const multipartDoc = await repo.create({
      bucketName,
      minioKey: key,
      expiredTime: t1,
      multipart: { uploadId: 'u-lingering' }
    });
    const objectDoc = await repo.create({
      bucketName,
      minioKey: key,
      expiredTime: t1
    });

    await repo.extendExpirationUpsert({ bucketName, minioKey: key, expiredTime: t2 });
    const afterExtend = await findS3TtlRowsByKey({ bucketName, minioKey: key });
    expect(afterExtend).toHaveLength(2);
    expect(afterExtend.find((row) => String(row._id) === objectDoc._id)?.expiredTime).toEqual(t2);
    expect(afterExtend.find((row) => String(row._id) === multipartDoc._id)?.expiredTime).toEqual(
      t1
    );

    // deleteByKey 必须只删对象 TTL，保留残留的 multipart abort 记录。
    expect(await repo.deleteByKey({ bucketName, minioKey: key })).toBe(1);
    const afterDeleteKey = await findS3TtlRowsByKey({ bucketName, minioKey: key });
    expect(afterDeleteKey).toHaveLength(1);
    expect(String(afterDeleteKey[0]._id)).toBe(multipartDoc._id);
    expect(afterDeleteKey[0].multipart).toEqual({ uploadId: 'u-lingering' });

    // deleteByKeys 同样只删对象 TTL，不触碰 multipart abort 记录。
    await repo.create({ bucketName, minioKey: key, expiredTime: t2 });
    expect(await repo.deleteByKeys({ bucketName, minioKeys: [key] })).toBe(1);
    const afterDeleteKeys = await findS3TtlRowsByKey({ bucketName, minioKey: key });
    expect(afterDeleteKeys).toHaveLength(1);
    expect(String(afterDeleteKeys[0]._id)).toBe(multipartDoc._id);

    // 显式 multipart: null 的历史普通对象记录同样被续期、立即到期、单 key/批量转正覆盖，且不影响同 key 分片记录。
    const nullSingleKey = 'dataset/ds-null/single.pdf';
    const nullBatchKey = 'chat/app/app-1/u1/c1/batch.png';
    const futureT1 = new Date('2026-06-01T10:00:00.000Z');
    const futureT2 = new Date('2026-06-01T12:00:00.000Z');
    const expireNow = new Date('2026-06-01T08:00:00.000Z');
    await ctx.insertRawRow({
      table: S3TtlCollectionName,
      row: {
        _id: new Types.ObjectId(),
        bucketName,
        minioKey: nullSingleKey,
        expiredTime: futureT1,
        multipart: null
      }
    });
    await ctx.insertRawRow({
      table: S3TtlCollectionName,
      row: {
        _id: new Types.ObjectId(),
        bucketName,
        minioKey: nullBatchKey,
        expiredTime: futureT1,
        multipart: null
      }
    });
    const nullCoexistingMp = await repo.create({
      bucketName,
      minioKey: nullSingleKey,
      expiredTime: futureT1,
      multipart: { uploadId: 'u-null-sibling' }
    });

    await repo.extendExpirationUpsert({
      bucketName,
      minioKey: nullSingleKey,
      expiredTime: futureT2
    });
    const nullRowsAfterExtend = await findS3TtlRowsByKey({ bucketName, minioKey: nullSingleKey });
    expect(nullRowsAfterExtend).toHaveLength(2);
    expect(nullRowsAfterExtend.find((row) => row.multipart === null)?.expiredTime).toEqual(
      futureT2
    );

    const expiredNullRow = await repo.expireNowUpsert({
      bucketName,
      minioKey: nullSingleKey,
      expiredTime: expireNow
    });
    expect(expiredNullRow.expiredTime).toEqual(expireNow);
    expect(expiredNullRow.multipart).toBeUndefined();

    expect(await repo.deleteByKey({ bucketName, minioKey: nullSingleKey })).toBe(1);
    expect(await repo.deleteByKeys({ bucketName, minioKeys: [nullBatchKey] })).toBe(1);

    const expiredAfterPromotion = await repo.findExpired({
      before: new Date('2026-06-02T00:00:00.000Z')
    });
    const expiredNormalKeys = expiredAfterPromotion.items
      .filter((item) => item.multipart === undefined)
      .map((item) => item.minioKey);
    expect(expiredNormalKeys).not.toContain(nullSingleKey);
    expect(expiredNormalKeys).not.toContain(nullBatchKey);
    expect(await findS3TtlRowsByKey({ bucketName, minioKey: nullSingleKey })).toEqual([
      expect.objectContaining({
        _id: new Types.ObjectId(nullCoexistingMp._id),
        multipart: { uploadId: 'u-null-sibling' }
      })
    ]);
  });

  it('handles all 4 finalizeMultipartUpload states and deleteMultipartUpload using create({ multipart })', async () => {
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'stream/obj',
      expiredTime: new Date('2026-02-01T00:00:00.000Z'),
      multipart: { uploadId: 'u-final' }
    });

    expect(
      await repo.finalizeMultipartUpload({
        bucketName: 'fastgpt-private',
        minioKey: 'stream/obj',
        uploadId: 'u-other'
      })
    ).toBe('not_found');

    expect(
      await repo.finalizeMultipartUpload({
        bucketName: 'fastgpt-private',
        minioKey: 'stream/obj',
        uploadId: 'u-final'
      })
    ).toBe('finalized');

    // Idempotent repeat call
    expect(
      await repo.finalizeMultipartUpload({
        bucketName: 'fastgpt-private',
        minioKey: 'stream/obj',
        uploadId: 'u-final'
      })
    ).toBe('already_finalized');

    // Missing document
    expect(
      await repo.finalizeMultipartUpload({
        bucketName: 'fastgpt-private',
        minioKey: 'stream/missing',
        uploadId: 'u-final'
      })
    ).toBe('not_found');

    // pending_multipart when updateOne fails to unset multipart while record still holds uploadId
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'stream/stuck',
      expiredTime: new Date('2026-02-01T00:00:00.000Z'),
      multipart: { uploadId: 'u-stuck' }
    });
    const spy = vi.spyOn(getMongoModel(), 'updateOne').mockResolvedValueOnce({
      acknowledged: true,
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 0,
      upsertedId: null
    });
    try {
      expect(
        await repo.finalizeMultipartUpload({
          bucketName: 'fastgpt-private',
          minioKey: 'stream/stuck',
          uploadId: 'u-stuck'
        })
      ).toBe('pending_multipart');
    } finally {
      spy.mockRestore();
    }

    expect(
      await repo.deleteMultipartUpload({
        bucketName: 'fastgpt-private',
        minioKey: 'stream/stuck',
        uploadId: 'u-stuck'
      })
    ).toBe(1);
    expect(
      await findS3TtlRowsByKey({ bucketName: 'fastgpt-private', minioKey: 'stream/stuck' })
    ).toEqual([]);
  });

  it('paginates expired rows using keyset cursor and authoritative serverTime snapshot, tolerating corrupted multipart rows', async () => {
    const serverNow = await getCurrentMongoServerTime(s3TtlMongoCollection);
    const past1 = new Date(serverNow.getTime() - 60_000);
    const past2 = new Date(serverNow.getTime() - 30_000);
    const future = new Date(serverNow.getTime() + 600_000);

    // Seed expired rows including multi-page same-millisecond ties + future row + raw corrupted multipart records
    const d1 = await repo.create({ bucketName: 'b', minioKey: 'k1', expiredTime: past1 });
    const d2 = await repo.create({ bucketName: 'b', minioKey: 'k2', expiredTime: past1 });
    const d2b = await repo.create({ bucketName: 'b', minioKey: 'k2b', expiredTime: past1 });
    const d3 = await repo.create({ bucketName: 'b', minioKey: 'k3', expiredTime: past2 });
    await repo.create({ bucketName: 'b', minioKey: 'future', expiredTime: future });

    await ctx.insertRawRow({
      table: S3TtlCollectionName,
      row: {
        _id: new Types.ObjectId(),
        bucketName: 'b',
        minioKey: 'corrupt-blank',
        expiredTime: past2,
        multipart: { uploadId: '   ', totalSize: 0 }
      }
    });
    await ctx.insertRawRow({
      table: S3TtlCollectionName,
      row: {
        _id: new Types.ObjectId(),
        bucketName: 'b',
        minioKey: 'corrupt-empty',
        expiredTime: past2,
        multipart: {}
      }
    });
    await ctx.insertRawRow({
      table: S3TtlCollectionName,
      row: {
        _id: new Types.ObjectId(),
        bucketName: 'b',
        minioKey: 'null-multipart',
        expiredTime: past2,
        multipart: null
      }
    });

    const collectedItems: S3TtlDomainDTO[] = [];
    let cursor: S3TtlExpiredCursor | undefined;
    let cutoff: Date | undefined;

    for (let page = 0; page < 10; page++) {
      const batch = await repo.findExpired({
        ...(cutoff ? { before: cutoff } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 2
      });
      cutoff ??= batch.serverTime;
      collectedItems.push(...batch.items);
      if (!batch.nextCursor) break;
      cursor = batch.nextCursor;
    }

    const seenKeys = collectedItems.map((item) => item.minioKey);
    expect(new Set(seenKeys).size).toBe(7);
    expect(seenKeys.slice(0, 3)).toEqual(
      expect.arrayContaining([d1.minioKey, d2.minioKey, d2b.minioKey])
    );
    expect(seenKeys.slice(3)).toEqual(
      expect.arrayContaining([d3.minioKey, 'corrupt-blank', 'corrupt-empty', 'null-multipart'])
    );
    expect(seenKeys).not.toContain('future');

    // Verify tolerant read shapes preserved corrupted multipart vs null normalization
    const corruptBlank = collectedItems.find((item) => item.minioKey === 'corrupt-blank')!;
    expect(corruptBlank.multipart).toEqual({ uploadId: '   ', totalSize: 0 });
    const corruptEmpty = collectedItems.find((item) => item.minioKey === 'corrupt-empty')!;
    expect(corruptEmpty.multipart).toEqual({});
    const nullMultipart = collectedItems.find((item) => item.minioKey === 'null-multipart')!;
    expect(nullMultipart.multipart).toBeUndefined();
  });

  it('rejects wrong-dialect/wrong-datasource DbSession on the first line before early returns', async () => {
    const model = getMongoModel();
    const rawSession = await model.db.startSession();
    const wrongDatasourceSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: rawSession
    });
    const foreignDialectSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      for (const [badTx, expectedPattern] of [
        [wrongDatasourceSession.session, /datasource mismatch/i],
        [foreignDialectSession.session, /dialect mismatch/i]
      ] as const) {
        await expect(
          repo.findPendingKeys({ bucketName: 'b', keys: [], tx: badTx })
        ).rejects.toThrow(expectedPattern);
        await expect(
          repo.deleteByKeys({ bucketName: 'b', minioKeys: [], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.claimForDeletion({ id: 'invalid-id', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.deleteById({ id: 'invalid-id', tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.create({ bucketName: 'b', minioKey: 'k', expiredTime: new Date(), tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.createBatchKeys({
            bucketName: 'b',
            keys: [],
            expiredTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.createPrefix({
            bucketName: 'b',
            prefixKey: 'dataset/ds1/',
            expiredTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.createPrefixes({
            bucketName: 'b',
            prefixKeys: [],
            expiredTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.extendExpirationUpsert({
            bucketName: 'b',
            minioKey: 'k',
            expiredTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.expireNowUpsert({
            bucketName: 'b',
            minioKey: 'k',
            expiredTime: new Date(),
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.finalizeMultipartUpload({
            bucketName: 'b',
            minioKey: 'k',
            uploadId: 'u',
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.findExpired({ limit: 1, tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.deleteByKey({ bucketName: 'b', minioKey: 'k', tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.deleteMultipartUpload({ bucketName: 'b', minioKey: 'k', uploadId: 'u', tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
      }
    } finally {
      wrongDatasourceSession.dispose();
      foreignDialectSession.dispose();
      await rawSession.endSession();
    }
  });

  it('commits and rolls back atomically inside runInTransaction and works with non-tx ClientSession', async () => {
    const committed = await runInTransaction(
      async (tx) => {
        const created = await repo.create({
          bucketName: 'b',
          minioKey: 'tx-commit',
          expiredTime: new Date('2026-03-01T00:00:00.000Z'),
          tx
        });
        await repo.extendExpirationUpsert({
          bucketName: 'b',
          minioKey: 'tx-commit',
          expiredTime: new Date('2026-03-01T01:00:00.000Z'),
          tx
        });
        return created;
      },
      { datasource: 'main', repos: [S3TtlRepoToken] }
    );
    expect(
      (await findS3TtlRowsByKey({ bucketName: 'b', minioKey: 'tx-commit' }))[0]?.expiredTime
    ).toEqual(new Date('2026-03-01T01:00:00.000Z'));

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.deleteByKey({ bucketName: 'b', minioKey: 'tx-commit', tx });
          await repo.extendExpirationUpsert({
            bucketName: 'b',
            minioKey: 'tx-rollback-new',
            expiredTime: new Date('2026-03-02T00:00:00.000Z'),
            tx
          });
          throw new Error('force rollback');
        },
        { datasource: 'main', repos: [S3TtlRepoToken] }
      )
    ).rejects.toThrow('force rollback');

    expect(
      await repo.findPendingKeys({ bucketName: 'b', keys: ['tx-commit', 'tx-rollback-new'] })
    ).toEqual(['tx-commit']);

    // Non-transaction ClientSession wrapper must also pass through cleanly
    const rawSession = await getMongoModel().db.startSession();
    try {
      const nonTxSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: rawSession
      }).session;
      expect(
        await repo.findPendingKeys({ bucketName: 'b', keys: ['tx-commit'], tx: nonTxSession })
      ).toEqual(['tx-commit']);
      await repo.deleteById({ id: committed._id, tx: nonTxSession });
      expect(
        await repo.findPendingKeys({ bucketName: 'b', keys: ['tx-commit'], tx: nonTxSession })
      ).toEqual([]);
    } finally {
      await rawSession.endSession();
    }
  });

  it('uses frozen Mongo indexes (IXSCAN) without blocking SORT across backlog pagination and bucket/key queries', async () => {
    const model = getMongoModel();
    const baseExpiredMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    await model.collection.insertMany([
      ...Array.from({ length: 5000 }, (_, i) => ({
        _id: new Types.ObjectId(),
        bucketName: 'fastgpt-private',
        minioKey: `expired-${i}`,
        expiredTime: new Date(baseExpiredMs + i * 1000)
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        _id: new Types.ObjectId(),
        bucketName: 'fastgpt-private',
        minioKey: `noise-${i}`,
        expiredTime: new Date('2027-01-01T00:00:00.000Z')
      }))
    ]);

    const explainActualFindQuery = async <T>(run: () => Promise<T>) => {
      let capturedQuery: ReturnType<typeof model.find> | undefined;
      const originalFind = model.find.bind(model);
      const findSpy = vi.spyOn(model, 'find').mockImplementation(((...args: unknown[]) => {
        const query = originalFind(...(args as Parameters<typeof model.find>));
        capturedQuery ??= query;
        return query;
      }) as typeof model.find);
      let result!: T;
      try {
        result = await run();
      } finally {
        findSpy.mockRestore();
      }
      expect(capturedQuery).toBeDefined();
      const explained = inspectMongoExplainResult(
        await capturedQuery!.clone().explain('executionStats')
      );
      return { result, explained };
    };

    const cutoff = new Date(baseExpiredMs + 6_000_000);
    const { result: page1Result, explained: page1Explained } = await explainActualFindQuery(() =>
      repo.findExpired({ before: cutoff })
    );
    const page1Cursor = page1Result.nextCursor;
    expect(page1Cursor).toBeDefined();
    expect(Object.keys(page1Cursor!).sort()).toEqual(['expiredTime', 'id']);
    expect(page1Explained.hasCollscan).toBe(false);
    expect(page1Explained.hasSort).toBe(false);
    expect(page1Explained.usesIndex('fg_s3_ttls_expired_time_id')).toBe(true);
    expect(page1Explained.explain.executionStats.nReturned).toBe(501);
    expect(page1Explained.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(501);
    expect(page1Explained.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(501);

    const { explained: page2Explained } = await explainActualFindQuery(() =>
      repo.findExpired({ before: cutoff, cursor: page1Cursor })
    );
    expect(page2Explained.hasCollscan).toBe(false);
    expect(page2Explained.hasSort).toBe(false);
    expect(page2Explained.usesIndex('fg_s3_ttls_expired_time_id')).toBe(true);
    expect(page2Explained.explain.executionStats.nReturned).toBe(501);
    expect(page2Explained.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(502);
    expect(page2Explained.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(502);

    const { explain: pendingSummary } = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () =>
        repo.findPendingKeys({
          bucketName: 'fastgpt-private',
          keys: ['expired-1']
        })
    });
    expect(pendingSummary.hasCollscan).toBe(false);
    expect(pendingSummary.hasSort).toBe(false);
    expect(pendingSummary.usesIndex('bucketName_1_minioKey_1')).toBe(true);
    expect(pendingSummary.explain.executionStats.totalDocsExamined).toBe(1);

    const { explain: deleteKeySummary } = await captureAndExplainMongoQuery({
      model,
      method: 'deleteOne',
      run: () =>
        repo.deleteByKey({
          bucketName: 'fastgpt-private',
          minioKey: 'expired-1'
        })
    });
    expect(deleteKeySummary.hasCollscan).toBe(false);
    expect(deleteKeySummary.hasSort).toBe(false);
    expect(deleteKeySummary.usesIndex('bucketName_1_minioKey_1')).toBe(true);
    expect(deleteKeySummary.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

    // 验证 findKeysByPrefix 严格隔离相邻前缀与批量 Outbox 记录、有界分页且 100% 走覆盖索引（totalDocsExamined === 0）。
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app/a1/chat1/sp_00000001.json.gz',
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app/a1/chat1/sp_00000002.json.gz',
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app/a1/chat1/sp_00000003.json.gz',
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });
    // 相邻前缀 chat10/ 与另一桶绝不能命中 chat1/ 前缀。
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app/a1/chat10/sp_99999999.json.gz',
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });
    await repo.create({
      bucketName: 'fastgpt-public',
      minioKey: 'tool-spill/app/a1/chat1/sp_public.json.gz',
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });
    await repo.createBatchKeys({
      bucketName: 'fastgpt-private',
      keys: ['tool-spill/app/a1/chat1/sp_batch_only.json.gz'],
      expiredTime: new Date('2026-05-01T00:00:00.000Z')
    });

    const { result: prefixPage1, explained: prefixPage1Explained } = await explainActualFindQuery(
      () =>
        repo.findKeysByPrefix({
          bucketName: 'fastgpt-private',
          prefix: 'tool-spill/app/a1/chat1/',
          limit: 2
        })
    );
    expect(prefixPage1Explained.hasCollscan).toBe(false);
    expect(prefixPage1Explained.hasSort).toBe(false);
    expect(prefixPage1Explained.usesIndex('bucketName_1_minioKey_1')).toBe(true);
    expect(prefixPage1Explained.explain.executionStats.totalDocsExamined).toBe(0);
    expect(prefixPage1).toEqual({
      keys: [
        'tool-spill/app/a1/chat1/sp_00000001.json.gz',
        'tool-spill/app/a1/chat1/sp_00000002.json.gz'
      ],
      nextAfterKey: 'tool-spill/app/a1/chat1/sp_00000002.json.gz'
    });

    const prefixPage2 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: 'tool-spill/app/a1/chat1/',
      afterKey: prefixPage1.nextAfterKey,
      limit: 2
    });
    expect(prefixPage2).toEqual({
      keys: ['tool-spill/app/a1/chat1/sp_00000003.json.gz']
    });

    // 多个会话共用一次范围查询。游标位于第一个前缀内时，第二个前缀不能丢失或重复。
    const { result: combined, explained: plan } = await explainActualFindQuery(() =>
      repo.findKeysByPrefix({
        bucketName: 'fastgpt-private',
        prefix: ['tool-spill/app/a1/chat10/', 'tool-spill/app/a1/chat1/'],
        afterKey: prefixPage1.nextAfterKey,
        limit: 2
      })
    );
    expect(combined.keys).toEqual([
      'tool-spill/app/a1/chat1/sp_00000003.json.gz',
      'tool-spill/app/a1/chat10/sp_99999999.json.gz'
    ]);
    expect(plan.usesIndex('bucketName_1_minioKey_1')).toBe(true);
    expect(plan.hasSort).toBe(false);
    expect(plan.explain.executionStats.totalDocsExamined).toBe(0);

    // 验证 5,000 条同一毫秒到期记录全程保留且按默认 500 分页（共 10 页）时：
    // 1) 首/中/末页均按真实投影与 limit 走 fg_s3_ttls_expired_time_id IXSCAN、零内存 SORT，且 totalKeysExamined 与 totalDocsExamined 均有界（<= 501）；
    // 2) 游标大小固定为 { expiredTime, id } 且全量 5,000 条无重不漏。
    await model.deleteMany({});
    const tieTime = new Date(baseExpiredMs + 7_000_000);
    await model.collection.insertMany([
      ...Array.from({ length: 5000 }, (_, i) => ({
        _id: new Types.ObjectId(),
        bucketName: 'b-tie',
        minioKey: `tie-${i}`,
        expiredTime: tieTime
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        _id: new Types.ObjectId(),
        bucketName: 'b-tie',
        minioKey: `tie-future-${i}`,
        expiredTime: new Date('2027-01-01T00:00:00.000Z')
      }))
    ]);

    const tieCutoff = new Date(tieTime.getTime() + 1000);
    const seenTieIds: string[] = [];
    const explainPages = new Set([1, 5, 10]);
    let tieCursor: S3TtlExpiredCursor | undefined;
    let pageCount = 0;

    while (true) {
      pageCount += 1;
      const runBatch = () => repo.findExpired({ before: tieCutoff, cursor: tieCursor });

      if (explainPages.has(pageCount)) {
        const { result: batchResult, explained } = await explainActualFindQuery(runBatch);
        expect(explained.hasCollscan, `page ${pageCount} hit COLLSCAN`).toBe(false);
        expect(explained.hasSort, `page ${pageCount} hit SORT`).toBe(false);
        expect(
          explained.usesIndex('fg_s3_ttls_expired_time_id'),
          `page ${pageCount} did not use fg_s3_ttls_expired_time_id`
        ).toBe(true);
        expect(explained.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(501);
        expect(explained.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(501);
        expect(explained.explain.executionStats.nReturned).toBe(pageCount === 10 ? 500 : 501);

        seenTieIds.push(...batchResult.items.map((item) => item._id));
        if (!batchResult.nextCursor) break;
        expect(Object.keys(batchResult.nextCursor).sort()).toEqual(['expiredTime', 'id']);
        tieCursor = batchResult.nextCursor;
      } else {
        const batchResult = await runBatch();
        seenTieIds.push(...batchResult.items.map((item) => item._id));
        if (!batchResult.nextCursor) break;
        expect(Object.keys(batchResult.nextCursor).sort()).toEqual(['expiredTime', 'id']);
        tieCursor = batchResult.nextCursor;
      }
    }

    expect(pageCount).toBe(10);
    expect(seenTieIds).toHaveLength(5000);
    expect(new Set(seenTieIds).size).toBe(5000);
  });
});

describe('S3TtlRepository Phase 1A runtime & legacy index compatibility', () => {
  it('fails closed on pure OceanBase runtime during Phase 1A', async () => {
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          injectRepo(S3TtlRepoToken).create({
            bucketName: 'b',
            minioKey: 'k',
            expiredTime: new Date('2026-04-01T00:00:00.000Z')
          }),
        () => injectRepo(S3TtlRepoToken).findPendingKeys({ bucketName: 'b', keys: ['k'] }),
        () => injectRepo(S3TtlRepoToken).findExpired()
      ],
      expectedMessagePattern: /OceanBase.*not yet implemented/i
    });
  });

  it('routes to Mongo under hybrid OceanBase+Mongo runtime and rejects OceanBase-native DbSession', async () => {
    await runPhase1AHybridVerification({
      collections: [s3TtlMongoCollection],
      verify: async ({ foreignOceanBaseSession, getOceanBaseTxCalls }) => {
        const repo = injectRepo(S3TtlRepoToken);
        await runInTransaction(
          async (tx) => {
            await repo.create({
              bucketName: 'hybrid-bucket',
              minioKey: 'hybrid/key',
              expiredTime: new Date('2026-04-01T00:00:00.000Z'),
              tx
            });
          },
          { datasource: 'main', repos: [S3TtlRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(
          await repo.findPendingKeys({ bucketName: 'hybrid-bucket', keys: ['hybrid/key'] })
        ).toEqual(['hybrid/key']);

        await expect(
          repo.findPendingKeys({
            bucketName: 'hybrid-bucket',
            keys: ['hybrid/key'],
            tx: foreignOceanBaseSession
          })
        ).rejects.toThrow(DbConfigurationError);
      }
    });
  });

  it('matches pre-existing legacy s3_ttls indexes cleanly without drift warnings, errors, or TTL expiry', async () => {
    const mongo = await createMongoTestHarness({
      collections: []
    });
    try {
      // Simulate an existing production database upgraded in-place from the legacy s3_ttls model
      const { report: syncResult, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: mongo.client,
        collection: s3TtlMongoCollection,
        legacyIndexes: [{ key: { expiredTime: 1 } }, { key: { bucketName: 1, minioKey: 1 } }]
      });
      expect(syncResult.created).toEqual([
        { collection: 's3_ttls', indexName: 'fg_s3_ttls_expired_time_id' }
      ]);
      expect(syncResult.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'expiredTime_1',
        'bucketName_1_minioKey_1'
      ]);

      const inspectResult = await inspectMongoIndexes({
        client: mongo.client,
        collections: [s3TtlMongoCollection]
      });
      expect(inspectResult.missingIndexes).toEqual([]);
      expect(inspectResult.optionMismatches).toEqual([]);
      expect(inspectResult.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.some((idx) => idx.expireAfterSeconds !== undefined)).toBe(false);
    } finally {
      await mongo.close();
    }
  });
});
