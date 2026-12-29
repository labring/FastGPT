import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types, type Model } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '../../../../db/transaction';
import { defineRepoToken, injectRepo } from '../../../../db/container';
import { DbConfigurationError, DbError } from '../../../../db/errors';
import { inspectMongoIndexes } from '../../../../db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  getOceanBaseExecutor
} from '../../../../db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '../../../../db/runtime';
import { DatasetCollectionRepoToken } from '../../../../db/repos/datasetCollection/repo';
import { moderationRecordMongoCollection } from '../../../../db/repos/moderationRecord/mongo/schema';
import { ModerationRecordRepoToken } from '../../../../db/repos/moderationRecord/repo';
import { s3DownloadAliasMongoCollection } from '../../../../db/repos/s3DownloadAlias/mongo/schema';
import { S3DownloadAliasRepoToken } from '../../../../db/repos/s3DownloadAlias/repo';
import { S3TtlRepoToken } from '../../../../db/repos/s3Ttl/repo';
import { s3UploadSessionMongoCollection } from '../../../../db/repos/s3UploadSession/mongo/schema';
import { S3UploadSessionRepoToken } from '../../../../db/repos/s3UploadSession/repo';
import { TeamMemberRepoToken } from '../../../../db/repos/teamMember/repo';
import { UsageRepoToken } from '../../../../db/repos/usage/repo';
import { UsageItemRepoToken } from '../../../../db/repos/usageItem/repo';
import { UserRepoToken } from '../../../../db/repos/user/repo';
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
import {
  S3_TTL_OCEANBASE_DDL,
  S3TtlTableName,
  type S3TtlDatabase
} from '../../../../db/repos/s3Ttl/oceanbase/table';

const backends = createContractBackends({
  mongoCollections: [s3TtlMongoCollection],
  oceanBaseTables: [S3TtlTableName],
  oceanBaseDdls: [S3_TTL_OCEANBASE_DDL]
});

describe.each(backends)('S3TtlRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;
  let repo: S3TtlRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(S3TtlRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  const getMongoModel = () =>
    getDbRuntime('mongo').bindMongoModel<S3TtlMongoDoc, Model<S3TtlMongoDoc>>(s3TtlMongoCollection);

  const getCurrentServerNow = async (): Promise<Date> => {
    if (ctx.dialect === 'mongo') {
      return getCurrentMongoServerTime(s3TtlMongoCollection);
    }
    const db = getOceanBaseExecutor<S3TtlDatabase>({ datasource: 'main' });
    const row = await db
      .selectNoFrom(() => sql<Date>`UTC_TIMESTAMP(3)`.as('db_now'))
      .executeTakeFirstOrThrow();
    return row.db_now;
  };

  const findS3TtlRowsByKey = async ({
    bucketName,
    minioKey
  }: {
    bucketName: string;
    minioKey: string;
  }): Promise<Array<{ _id: string; expiredTime: Date; multipart?: unknown }>> => {
    if (ctx.dialect === 'mongo') {
      const docs = await getMongoModel().find({ bucketName, minioKey }).sort({ _id: 1 }).lean();
      return docs.map((doc) => ({
        _id: String(doc._id),
        expiredTime: doc.expiredTime,
        ...(Object.hasOwn(doc, 'multipart') ? { multipart: doc.multipart } : {})
      }));
    }
    const rows = await getOceanBaseExecutor<S3TtlDatabase>({ datasource: 'main' })
      .selectFrom(S3TtlTableName)
      .selectAll()
      .where('bucket_name', '=', bucketName)
      .where('minio_key', '=', minioKey)
      .orderBy('_id', 'asc')
      .execute();
    return rows.map((row) => {
      const parsedJson =
        typeof row.multipart_json === 'string'
          ? (JSON.parse(row.multipart_json) as unknown)
          : row.multipart_json;
      const hasMultipart = row.multipart_upload_id !== null || parsedJson !== null;
      const multipart =
        hasMultipart && isPlainRecord(parsedJson)
          ? {
              ...parsedJson,
              ...(row.multipart_upload_id !== null ? { uploadId: row.multipart_upload_id } : {})
            }
          : row.multipart_upload_id !== null
            ? { uploadId: row.multipart_upload_id }
            : undefined;
      return {
        _id: row._id,
        expiredTime: row.expired_time,
        ...(multipart !== undefined ? { multipart } : {})
      };
    });
  };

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

  it('chunks large findPendingKeys and deleteByKeys batches cleanly beyond batch chunk limits', async () => {
    const expiredTime = new Date('2026-01-01T00:00:00.000Z');
    const chunkLimit =
      ctx.dialect === 'mongo'
        ? DEFAULT_MONGO_INSERT_CHUNK_SIZE
        : DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;
    const totalKeys = chunkLimit + 100;
    const targetKeys = Array.from({ length: totalKeys }, (_, i) => `chunk/key-${i}`);
    const queryKeys = [...targetKeys, targetKeys[0], '', 'chunk/missing'];

    if (ctx.dialect === 'mongo') {
      const model = getMongoModel();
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
      expect(deleted).toBe(totalKeys + 1);
    } else {
      const obDb = getOceanBaseExecutor<S3TtlDatabase>({ datasource: 'main' });
      const allSeedRows = [
        ...targetKeys.map((minioKey) => ({
          _id: createEntityId(),
          bucket_name: 'b-chunk',
          minio_key: minioKey,
          keys_json: null,
          prefix_key: null,
          expired_time: expiredTime,
          multipart_upload_id: null,
          multipart_json: null,
          deleting: 0
        })),
        {
          _id: createEntityId(),
          bucket_name: 'b-chunk',
          minio_key: targetKeys[0],
          keys_json: null,
          prefix_key: null,
          expired_time: expiredTime,
          multipart_upload_id: null,
          multipart_json: null,
          deleting: 0
        },
        {
          _id: createEntityId(),
          bucket_name: 'b-other',
          minio_key: targetKeys[0],
          keys_json: null,
          prefix_key: null,
          expired_time: expiredTime,
          multipart_upload_id: null,
          multipart_json: null,
          deleting: 0
        }
      ];
      for (let i = 0; i < allSeedRows.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await obDb
          .insertInto(S3TtlTableName)
          .values(allSeedRows.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }

      const selectSpy = vi.spyOn(obDb, 'selectFrom');
      const pending = await repo.findPendingKeys({
        bucketName: 'b-chunk',
        keys: queryKeys
      });
      expect(selectSpy).toHaveBeenCalledTimes(2);
      selectSpy.mockRestore();
      expect(pending).toHaveLength(totalKeys);
      expect(new Set(pending)).toEqual(new Set(targetKeys));

      const deleteSpy = vi.spyOn(obDb, 'deleteFrom');
      const deleted = await repo.deleteByKeys({
        bucketName: 'b-chunk',
        minioKeys: queryKeys
      });
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      deleteSpy.mockRestore();
      expect(deleted).toBe(totalKeys + 1);
    }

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

    // 同键存在多条普通对象记录时，仅更新其中一条并精确返回同一 _id，绝不更新 A 却返回 B 或误补插
    const multiKey = 'temp/team-1/multi-same-key.csv';
    await repo.create({ bucketName, minioKey: multiKey, expiredTime: future });
    await repo.create({ bucketName, minioKey: multiKey, expiredTime: future });
    await repo.create({
      bucketName,
      minioKey: multiKey,
      expiredTime: future,
      multipart: { uploadId: 'u-multi-separate' }
    });
    const expiredMulti = await repo.expireNowUpsert({
      bucketName,
      minioKey: multiKey,
      expiredTime: now
    });
    const multiRows = await findS3TtlRowsByKey({ bucketName, minioKey: multiKey });
    expect(multiRows).toHaveLength(3);
    const updatedMultiRow = multiRows.find((row) => String(row._id) === expiredMulti._id);
    expect(updatedMultiRow?.expiredTime).toEqual(now);
    const untouchedSiblingRows = multiRows.filter((row) => String(row._id) !== expiredMulti._id);
    expect(untouchedSiblingRows).toHaveLength(2);
    expect(
      untouchedSiblingRows.every((row) => row.expiredTime.getTime() === future.getTime())
    ).toBe(true);

    // 显式传入外部 tx 时复用当前事务：回滚不落地、提交生效且不重复补插
    const txReuseKey = 'temp/team-1/tx-reuse.csv';
    const txSeed = await repo.create({ bucketName, minioKey: txReuseKey, expiredTime: future });
    await expect(
      runInTransaction(
        async (tx) => {
          const updatedInTx = await repo.expireNowUpsert({
            bucketName,
            minioKey: txReuseKey,
            expiredTime: now,
            tx
          });
          expect(updatedInTx._id).toBe(txSeed._id);
          throw new Error('rollback expireNowUpsert');
        },
        { datasource: 'main', repos: [S3TtlRepoToken] }
      )
    ).rejects.toThrow('rollback expireNowUpsert');
    expect(
      (await findS3TtlRowsByKey({ bucketName, minioKey: txReuseKey }))[0]?.expiredTime
    ).toEqual(future);

    const committedTxRes = await runInTransaction(
      (tx) =>
        repo.expireNowUpsert({
          bucketName,
          minioKey: txReuseKey,
          expiredTime: now,
          tx
        }),
      { datasource: 'main', repos: [S3TtlRepoToken] }
    );
    expect(committedTxRes._id).toBe(txSeed._id);
    const afterCommitTxRows = await findS3TtlRowsByKey({ bucketName, minioKey: txReuseKey });
    expect(afterCommitTxRows).toHaveLength(1);
    expect(afterCommitTxRows[0]?.expiredTime).toEqual(now);

    // OceanBase 并发交错回归：deleteByKey 升格清理与 expireNowUpsert 并发时通过短事务 FOR UPDATE 串行化，
    // 绝不因旧行刚被删就误触发幽灵重插或回读错行。
    if (ctx.dialect === 'oceanbase') {
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      // 场景 A：deleteByKey 事务先锁住并删除旧行（提交前交错发起 expireNowUpsert）
      const raceCommitKey = 'temp/team-1/race-promote-commit.csv';
      const seedCommit = await repo.create({
        bucketName,
        minioKey: raceCommitKey,
        expiredTime: future
      });
      let notifyDeleteLocked!: () => void;
      const deleteLocked = new Promise<void>((resolve) => {
        notifyDeleteLocked = resolve;
      });
      const txDeleteCommitPromise = runInTransaction(
        async (tx) => {
          const deleted = await repo.deleteByKey({ bucketName, minioKey: raceCommitKey, tx });
          expect(deleted).toBe(1);
          notifyDeleteLocked();
          await pause(60);
          return deleted;
        },
        { datasource: 'main', repos: [S3TtlRepoToken] }
      );
      await deleteLocked;
      const [deletedCount, upsertedAfterCommit] = await Promise.all([
        txDeleteCommitPromise,
        repo.expireNowUpsert({ bucketName, minioKey: raceCommitKey, expiredTime: now })
      ]);
      expect(deletedCount).toBe(1);
      expect(upsertedAfterCommit._id).not.toBe(seedCommit._id);
      const rowsAfterCommit = await findS3TtlRowsByKey({ bucketName, minioKey: raceCommitKey });
      expect(rowsAfterCommit).toHaveLength(1);
      expect(String(rowsAfterCommit[0]?._id)).toBe(upsertedAfterCommit._id);

      // 场景 B：deleteByKey 事务锁住后回滚，并发 expireNowUpsert 阻塞等待后原地更新同一 _id，不产生重复行
      const raceRollbackKey = 'temp/team-1/race-promote-rollback.csv';
      const seedRollback = await repo.create({
        bucketName,
        minioKey: raceRollbackKey,
        expiredTime: future
      });
      let notifyRollbackLocked!: () => void;
      let rejectRollbackLocked!: (reason?: unknown) => void;
      const rollbackLocked = new Promise<void>((resolve, reject) => {
        notifyRollbackLocked = resolve;
        rejectRollbackLocked = reject;
      });
      const txDeleteRollbackPromise = runInTransaction(
        async (tx) => {
          const deleted = await repo.deleteByKey({ bucketName, minioKey: raceRollbackKey, tx });
          if (deleted !== 1) {
            const err = new Error(`Expected deleteByKey to delete 1 row, got ${deleted}`);
            rejectRollbackLocked(err);
            throw err;
          }
          notifyRollbackLocked();
          await pause(60);
          throw new Error('abort promotion lock');
        },
        { datasource: 'main', repos: [S3TtlRepoToken] }
      );
      const safeRollbackPromise = txDeleteRollbackPromise.catch((err: unknown) => {
        rejectRollbackLocked(err);
        return err;
      });
      await rollbackLocked;
      const [rollbackRes, upsertedAfterRollback] = await Promise.all([
        safeRollbackPromise,
        repo.expireNowUpsert({ bucketName, minioKey: raceRollbackKey, expiredTime: now })
      ]);
      expect(rollbackRes).toBeInstanceOf(Error);
      expect(rollbackRes instanceof Error ? rollbackRes.message : undefined).toBe(
        'abort promotion lock'
      );
      expect(upsertedAfterRollback._id).toBe(seedRollback._id);
      expect(upsertedAfterRollback.expiredTime).toEqual(now);
      const rowsAfterRollback = await findS3TtlRowsByKey({ bucketName, minioKey: raceRollbackKey });
      expect(rowsAfterRollback).toHaveLength(1);

      // 场景 C：expireNowUpsert 持锁更新未提交期间，并发 deleteByKey 必须阻塞等待到更新提交后完整删空，不留幽灵记录
      const raceUpsertFirstKey = 'temp/team-1/race-upsert-then-promote.csv';
      const seedUpsertFirst = await repo.create({
        bucketName,
        minioKey: raceUpsertFirstKey,
        expiredTime: future
      });
      let notifyUpsertLocked!: () => void;
      const upsertLocked = new Promise<void>((resolve) => {
        notifyUpsertLocked = resolve;
      });
      const txUpsertPromise = runInTransaction(
        async (tx) => {
          const updated = await repo.expireNowUpsert({
            bucketName,
            minioKey: raceUpsertFirstKey,
            expiredTime: now,
            tx
          });
          notifyUpsertLocked();
          await pause(60);
          return updated;
        },
        { datasource: 'main', repos: [S3TtlRepoToken] }
      );
      await upsertLocked;
      const [upsertedFirst, deletedAfterUpsert] = await Promise.all([
        txUpsertPromise,
        repo.deleteByKey({ bucketName, minioKey: raceUpsertFirstKey })
      ]);
      expect(upsertedFirst._id).toBe(seedUpsertFirst._id);
      expect(deletedAfterUpsert).toBe(1);
      expect(await findS3TtlRowsByKey({ bucketName, minioKey: raceUpsertFirstKey })).toEqual([]);
      expect(await repo.claimForDeletion({ id: upsertedFirst._id })).toBe(false);
    }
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
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: S3TtlCollectionName,
            row: {
              _id: new Types.ObjectId(),
              bucketName,
              minioKey: nullSingleKey,
              expiredTime: futureT1,
              multipart: null
            }
          }
        : {
            table: S3TtlTableName,
            row: {
              _id: createEntityId(),
              bucket_name: bucketName,
              minio_key: nullSingleKey,
              keys_json: null,
              prefix_key: null,
              expired_time: futureT1,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: S3TtlCollectionName,
            row: {
              _id: new Types.ObjectId(),
              bucketName,
              minioKey: nullBatchKey,
              expiredTime: futureT1,
              multipart: null
            }
          }
        : {
            table: S3TtlTableName,
            row: {
              _id: createEntityId(),
              bucket_name: bucketName,
              minio_key: nullBatchKey,
              keys_json: null,
              prefix_key: null,
              expired_time: futureT1,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          }
    );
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
    expect(
      nullRowsAfterExtend.find((row) => row.multipart === null || row.multipart === undefined)
        ?.expiredTime
    ).toEqual(futureT2);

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
        _id: nullCoexistingMp._id,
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

    // pending_multipart when update fails to clear multipart while record still holds uploadId
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'stream/stuck',
      expiredTime: new Date('2026-02-01T00:00:00.000Z'),
      multipart: { uploadId: 'u-stuck' }
    });
    if (ctx.dialect === 'mongo') {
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
    const serverNow = await getCurrentServerNow();
    const past1 = new Date(serverNow.getTime() - 60_000);
    const past2 = new Date(serverNow.getTime() - 30_000);
    const future = new Date(serverNow.getTime() + 600_000);

    // Seed expired rows including multi-page same-millisecond ties + future row + raw corrupted multipart records
    const d1 = await repo.create({ bucketName: 'b', minioKey: 'k1', expiredTime: past1 });
    const d2 = await repo.create({ bucketName: 'b', minioKey: 'k2', expiredTime: past1 });
    const d2b = await repo.create({ bucketName: 'b', minioKey: 'k2b', expiredTime: past1 });
    const d3 = await repo.create({ bucketName: 'b', minioKey: 'k3', expiredTime: past2 });
    await repo.create({ bucketName: 'b', minioKey: 'future', expiredTime: future });

    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: S3TtlCollectionName,
            row: {
              _id: new Types.ObjectId(),
              bucketName: 'b',
              minioKey: 'corrupt-blank',
              expiredTime: past2,
              multipart: { uploadId: '   ', totalSize: 0 }
            }
          }
        : {
            table: S3TtlTableName,
            row: {
              _id: createEntityId(),
              bucket_name: 'b',
              minio_key: 'corrupt-blank',
              keys_json: null,
              prefix_key: null,
              expired_time: past2,
              multipart_upload_id: '   ',
              multipart_json: JSON.stringify({ uploadId: '   ', totalSize: 0 }),
              deleting: 0
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: S3TtlCollectionName,
            row: {
              _id: new Types.ObjectId(),
              bucketName: 'b',
              minioKey: 'corrupt-empty',
              expiredTime: past2,
              multipart: {}
            }
          }
        : {
            table: S3TtlTableName,
            row: {
              _id: createEntityId(),
              bucket_name: 'b',
              minio_key: 'corrupt-empty',
              keys_json: null,
              prefix_key: null,
              expired_time: past2,
              multipart_upload_id: null,
              multipart_json: JSON.stringify({}),
              deleting: 0
            }
          }
    );
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: S3TtlCollectionName,
            row: {
              _id: new Types.ObjectId(),
              bucketName: 'b',
              minioKey: 'null-multipart',
              expiredTime: past2,
              multipart: null
            }
          }
        : {
            table: S3TtlTableName,
            row: {
              _id: createEntityId(),
              bucket_name: 'b',
              minio_key: 'null-multipart',
              keys_json: null,
              prefix_key: null,
              expired_time: past2,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          }
    );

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

  it('paginates findKeysByPrefix cleanly with range-bound wildcard isolation, adjacent prefix isolation, and bucket isolation', async () => {
    const expiredTime = new Date('2026-05-01T00:00:00.000Z');
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_1/chat%a/sp_0001.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_1/chat%a/sp_0002.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/appX1/chatZa/sp_wildcard_leak.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-public',
      minioKey: 'tool-spill/app_1/chat%a/sp_other_bucket.gz',
      expiredTime
    });
    await repo.createBatchKeys({
      bucketName: 'fastgpt-private',
      keys: ['tool-spill/app_1/chat%a/sp_batch.gz'],
      expiredTime
    });

    const page1 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: 'tool-spill/app_1/chat%a/',
      limit: 1
    });
    expect(page1).toEqual({
      keys: ['tool-spill/app_1/chat%a/sp_0001.gz'],
      nextAfterKey: 'tool-spill/app_1/chat%a/sp_0001.gz'
    });

    const page2 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: 'tool-spill/app_1/chat%a/',
      afterKey: page1.nextAfterKey,
      limit: 5
    });
    expect(page2).toEqual({
      keys: ['tool-spill/app_1/chat%a/sp_0002.gz']
    });

    // Multi-prefix pagination: unordered prefix array merges in UTF-8 order without duplicates or drops
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat1/sp_0001.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat1/sp_0002.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat1/sp_0003.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat10/sp_0001.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat2/sp_0001.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_multi/chat20/sp_excluded.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-public',
      minioKey: 'tool-spill/app_multi/chat1/sp_other_bucket.gz',
      expiredTime
    });

    const unorderedPrefixes = [
      'tool-spill/app_multi/chat2/',
      'tool-spill/app_multi/chat10/',
      'tool-spill/app_multi/chat1/'
    ];
    const multiPage1 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: unorderedPrefixes,
      limit: 2
    });
    expect(multiPage1).toEqual({
      keys: ['tool-spill/app_multi/chat1/sp_0001.gz', 'tool-spill/app_multi/chat1/sp_0002.gz'],
      nextAfterKey: 'tool-spill/app_multi/chat1/sp_0002.gz'
    });

    // Cursor inside first prefix still yields trailing keys of first prefix plus subsequent prefixes
    const multiPage2 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: unorderedPrefixes,
      afterKey: multiPage1.nextAfterKey,
      limit: 2
    });
    expect(multiPage2).toEqual({
      keys: ['tool-spill/app_multi/chat1/sp_0003.gz', 'tool-spill/app_multi/chat10/sp_0001.gz'],
      nextAfterKey: 'tool-spill/app_multi/chat10/sp_0001.gz'
    });

    const multiPage3 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: unorderedPrefixes,
      afterKey: multiPage2.nextAfterKey,
      limit: 2
    });
    expect(multiPage3).toEqual({
      keys: ['tool-spill/app_multi/chat2/sp_0001.gz']
    });

    const collectedMultiKeys = [...multiPage1.keys, ...multiPage2.keys, ...multiPage3.keys];
    expect(collectedMultiKeys).toEqual([
      'tool-spill/app_multi/chat1/sp_0001.gz',
      'tool-spill/app_multi/chat1/sp_0002.gz',
      'tool-spill/app_multi/chat1/sp_0003.gz',
      'tool-spill/app_multi/chat10/sp_0001.gz',
      'tool-spill/app_multi/chat2/sp_0001.gz'
    ]);

    // afterKey past all prefixes returns empty keys cleanly
    expect(
      await repo.findKeysByPrefix({
        bucketName: 'fastgpt-private',
        prefix: unorderedPrefixes,
        afterKey: 'tool-spill/app_multi/chat99/',
        limit: 5
      })
    ).toEqual({ keys: [] });
    expect(
      await repo.findKeysByPrefix({
        bucketName: 'fastgpt-private',
        prefix: unorderedPrefixes,
        afterKey: 'tool-spill/app_multi/chat2/sp_0001.gz',
        limit: 5
      })
    ).toEqual({ keys: [] });

    // UTF-8 byte order vs UTF-16: '！' (U+FF01, EF BC 81) precedes '😀' (U+1F600, F0 9F 98 80)
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_utf8/😀/k1.gz',
      expiredTime
    });
    await repo.create({
      bucketName: 'fastgpt-private',
      minioKey: 'tool-spill/app_utf8/！/k1.gz',
      expiredTime
    });
    const utf8Prefixes = ['tool-spill/app_utf8/😀/', 'tool-spill/app_utf8/！/'];
    const utf8Page1 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: utf8Prefixes,
      limit: 1
    });
    expect(utf8Page1).toEqual({
      keys: ['tool-spill/app_utf8/！/k1.gz'],
      nextAfterKey: 'tool-spill/app_utf8/！/k1.gz'
    });
    const utf8Page2 = await repo.findKeysByPrefix({
      bucketName: 'fastgpt-private',
      prefix: utf8Prefixes,
      afterKey: utf8Page1.nextAfterKey,
      limit: 2
    });
    expect(utf8Page2).toEqual({
      keys: ['tool-spill/app_utf8/😀/k1.gz']
    });
  });

  it('rejects wrong-dialect/wrong-datasource DbSession on the first line before early returns', async () => {
    const rawSession =
      ctx.dialect === 'mongo' ? await getMongoModel().db.startSession() : undefined;
    const wrongDatasourceSession = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: rawSession ?? {}
    });
    const foreignDialectSession = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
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
        await expect(
          repo.findKeysByPrefix({ bucketName: 'b', prefix: 'a/b/', tx: badTx })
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
      await rawSession?.endSession();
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

    // Non-transaction ClientSession wrapper must also pass through cleanly on MongoDB
    if (ctx.dialect === 'mongo') {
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
    }
  });

  it('uses frozen Mongo indexes (IXSCAN) without blocking SORT across backlog pagination and bucket/key queries', async () => {
    if (ctx.dialect !== 'mongo') {
      return;
    }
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
    expect(pendingSummary.explain.executionStats.nReturned).toBe(1);
    expect(pendingSummary.explain.executionStats.totalKeysExamined).toBe(1);
    expect(pendingSummary.explain.executionStats.totalDocsExamined).toBe(0);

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

  it('uses declared OceanBase indexes across findExpired, findPendingKeys, findKeysByPrefix range OR, and deleteByKey (EXPLAIN)', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const obDb = getOceanBaseExecutor<S3TtlDatabase>({ datasource: 'main' });
    const baseExpiredMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    await obDb
      .insertInto(S3TtlTableName)
      .values(
        Array.from({ length: 120 }, (_, i) => ({
          _id: createEntityId(),
          bucket_name: i % 3 === 0 ? 'fastgpt-public' : 'fastgpt-private',
          minio_key:
            i < 10
              ? `tool-spill/app/a1/chat1/sp_${String(i).padStart(4, '0')}.gz`
              : i < 20
                ? `tool-spill/app/a1/chat2/sp_${String(i).padStart(4, '0')}.gz`
                : `explain/other-${String(i).padStart(4, '0')}.bin`,
          keys_json: null,
          prefix_key: null,
          expired_time: new Date(baseExpiredMs + i * 1000),
          multipart_upload_id: null,
          multipart_json: null,
          deleting: 0
        }))
      )
      .execute();
    await sql`ANALYZE TABLE ${sql.table(S3TtlTableName)}`.execute(obDb);

    const cutoff = new Date(baseExpiredMs + 50_000);
    const findExpiredPlans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () => repo.findExpired({ before: cutoff, limit: 10 })
    });
    expect(findExpiredPlans).toHaveLength(1);
    expect(findExpiredPlans[0]?.plan).toContain('fg_s3_ttls_expired_time_id');
    expect(findExpiredPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

    const firstExpiredPage = await repo.findExpired({ before: cutoff, limit: 10 });
    expect(firstExpiredPage.nextCursor).toBeDefined();
    const findExpiredPage2Plans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findExpired({ before: cutoff, cursor: firstExpiredPage.nextCursor, limit: 10 })
    });
    expect(findExpiredPage2Plans).toHaveLength(1);
    expect(findExpiredPage2Plans[0]?.plan).toContain('fg_s3_ttls_expired_time_id');
    expect(findExpiredPage2Plans[0]?.plan).not.toContain('TABLE FULL SCAN');

    const pendingPlans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findPendingKeys({
          bucketName: 'fastgpt-private',
          keys: ['explain/other-0025.bin']
        })
    });
    expect(pendingPlans).toHaveLength(1);
    expect(pendingPlans[0]?.plan).toContain('fg_s3_ttls_bucket_key');
    expect(pendingPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

    const singlePrefixPlans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findKeysByPrefix({
          bucketName: 'fastgpt-private',
          prefix: 'tool-spill/app/a1/chat1/',
          limit: 5
        })
    });
    expect(singlePrefixPlans).toHaveLength(1);
    expect(singlePrefixPlans[0]?.plan).toContain('fg_s3_ttls_bucket_key');
    expect(singlePrefixPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

    const multiPrefixPlans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.findKeysByPrefix({
          bucketName: 'fastgpt-private',
          prefix: ['tool-spill/app/a1/chat1/', 'tool-spill/app/a1/chat2/'],
          afterKey: 'tool-spill/app/a1/chat1/sp_0002.gz',
          limit: 5
        })
    });
    expect(multiPrefixPlans).toHaveLength(1);
    expect(multiPrefixPlans[0]?.plan).toContain('fg_s3_ttls_bucket_key');
    expect(multiPrefixPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

    const deleteKeyPlans = await explainCapturedOceanBaseQueries({
      db: obDb,
      run: () =>
        repo.deleteByKey({
          bucketName: 'fastgpt-private',
          minioKey: 'explain/other-0025.bin'
        })
    });
    expect(deleteKeyPlans.length).toBeGreaterThanOrEqual(1);
    for (const { plan } of deleteKeyPlans) {
      expect(plan).toContain('fg_s3_ttls_bucket_key');
      expect(plan).not.toContain('TABLE FULL SCAN');
    }
  });
});

describe('S3TtlRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL without UNIQUE constraint on (bucket_name, minio_key)', () => {
    expect(S3_TTL_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `s3_ttls`');
    expect(S3_TTL_OCEANBASE_DDL).toContain('`multipart_upload_id` VARCHAR(512) NULL');
    expect(S3_TTL_OCEANBASE_DDL).toContain('`deleting` TINYINT(1) NOT NULL DEFAULT 0');
    expect(S3_TTL_OCEANBASE_DDL).toContain(
      'KEY `fg_s3_ttls_expired_time_id` (`expired_time`, `_id`)'
    );
    expect(S3_TTL_OCEANBASE_DDL).toContain(
      'KEY `fg_s3_ttls_bucket_key` (`bucket_name`, `minio_key`)'
    );
    expect(S3_TTL_OCEANBASE_DDL).not.toContain('UNIQUE KEY');
    expect(S3_TTL_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles UTC_TIMESTAMP(3), GREATEST/LEAST upserts, keyset pagination, range-bound prefix queries, and finalize pending_multipart (L0)', async () => {
    const now = new Date('2026-12-15T10:00:00.123Z');
    const id1 = createEntityId();
    const id2 = createEntityId();
    const vanishedId = createEntityId();
    let txRunnerCalls = 0;

    const { db, queries } = createMockOceanBaseKysely((q) => {
      const normalized = q.sql.toLowerCase();
      if (normalized.includes('utc_timestamp(3)') && normalized.includes('now_utc')) {
        return { rows: [{ now_utc: now }] };
      }
      if (normalized.startsWith('insert into `s3_ttls`')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized.startsWith('update `s3_ttls`')) {
        if (q.parameters.includes('u-stuck') || normalized.includes('greatest(')) {
          return { rows: [], numAffectedRows: 0n };
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized.includes('select `_id` from `s3_ttls`') && q.parameters.includes('u-stuck')) {
        return { rows: [{ _id: id1 }] };
      }
      if (normalized.includes('order by `expired_time` asc, `_id` asc')) {
        return {
          rows: [
            {
              _id: id1,
              bucket_name: 'b',
              minio_key: 'k1',
              keys_json: null,
              prefix_key: null,
              expired_time: now,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            },
            {
              _id: id2,
              bucket_name: 'b',
              minio_key: 'k2',
              keys_json: null,
              prefix_key: null,
              expired_time: now,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          ]
        };
      }
      if (normalized.includes('order by `minio_key` asc')) {
        return { rows: [{ minio_key: 'a_1/b%2/f.txt' }] };
      }
      if (normalized.includes('from `s3_ttls`') && normalized.includes('for update')) {
        if (q.parameters.includes('k-vanished')) {
          return {
            rows: [
              {
                _id: vanishedId,
                bucket_name: 'b',
                minio_key: 'k-vanished',
                keys_json: null,
                prefix_key: null,
                expired_time: now,
                multipart_upload_id: null,
                multipart_json: null,
                deleting: 0
              }
            ]
          };
        }
        if (q.parameters.includes('k-unmatched')) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: id1,
              bucket_name: 'b',
              minio_key: 'k1',
              keys_json: null,
              prefix_key: null,
              expired_time: now,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          ]
        };
      }
      if (normalized.includes('from `s3_ttls`') && normalized.includes('where `_id` = ?')) {
        if (q.parameters.includes(vanishedId)) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: id1,
              bucket_name: 'b',
              minio_key: 'k1',
              keys_json: null,
              prefix_key: null,
              expired_time: now,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          ]
        };
      }
      if (normalized.includes('from `s3_ttls`')) {
        return {
          rows: [
            {
              _id: id1,
              bucket_name: 'b',
              minio_key: 'k1',
              keys_json: null,
              prefix_key: null,
              expired_time: now,
              multipart_upload_id: null,
              multipart_json: null,
              deleting: 0
            }
          ]
        };
      }
      if (normalized.startsWith('delete from `s3_ttls`')) {
        return { rows: [], numAffectedRows: 1n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => {
        txRunnerCalls += 1;
        return execute(db);
      }
    });

    const repo = injectRepo(S3TtlRepoToken);

    await repo.extendExpirationUpsert({
      bucketName: 'b',
      minioKey: 'k-new',
      expiredTime: now
    });
    expect(queries.some((q) => q.sql.includes('GREATEST(`expired_time`, ?)'))).toBe(true);

    // 1. 命中已存在行时：无 tx 开启短事务 FOR UPDATE -> 按 _id 更新 -> 按 _id 回读，禁止误插入新行
    const queriesBeforeHit = queries.length;
    const txCallsBeforeHit = txRunnerCalls;
    const expiredNow = await repo.expireNowUpsert({
      bucketName: 'b',
      minioKey: 'k1',
      expiredTime: now
    });
    expect(expiredNow._id).toBe(id1);
    expect(txRunnerCalls - txCallsBeforeHit).toBe(1);
    const hitQueries = queries.slice(queriesBeforeHit);
    expect(hitQueries.map((q) => q.sql.toLowerCase())).toEqual([
      expect.stringContaining('for update'),
      expect.stringContaining('where `_id` = ?'),
      expect.stringContaining('where `_id` = ?')
    ]);
    expect(hitQueries.some((q) => q.sql.toLowerCase().startsWith('insert into'))).toBe(false);
    expect(hitQueries[1]?.parameters).toContain(id1);
    expect(hitQueries[2]?.parameters).toContain(id1);

    // 2. 外部传入 tx 时直接复用，不再嵌套开启新事务
    const extTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: db
    });
    try {
      const txCallsBeforeExt = txRunnerCalls;
      const expiredWithExtTx = await repo.expireNowUpsert({
        bucketName: 'b',
        minioKey: 'k1',
        expiredTime: now,
        tx: extTx.session
      });
      expect(expiredWithExtTx._id).toBe(id1);
      expect(txRunnerCalls).toBe(txCallsBeforeExt);
    } finally {
      extTx.dispose('committed');
    }

    // 3. 初始未命中时才执行 INSERT，且更新后意外丢失行直接 fail-fast 抛 DbError 禁止补插幽灵行
    const queriesBeforeMiss = queries.length;
    const insertedNew = await repo.expireNowUpsert({
      bucketName: 'b',
      minioKey: 'k-unmatched',
      expiredTime: now
    });
    expect(insertedNew.minioKey).toBe('k-unmatched');
    const missQueries = queries.slice(queriesBeforeMiss);
    expect(missQueries.some((q) => q.sql.toLowerCase().startsWith('insert into'))).toBe(true);
    expect(missQueries.some((q) => q.sql.toLowerCase().startsWith('update'))).toBe(false);

    const queriesBeforeVanish = queries.length;
    await expect(
      repo.expireNowUpsert({
        bucketName: 'b',
        minioKey: 'k-vanished',
        expiredTime: now
      })
    ).rejects.toBeInstanceOf(DbError);
    expect(
      queries.slice(queriesBeforeVanish).some((q) => q.sql.toLowerCase().startsWith('insert into'))
    ).toBe(false);

    expect(
      await repo.finalizeMultipartUpload({
        bucketName: 'b',
        minioKey: 'k-stuck',
        uploadId: 'u-stuck'
      })
    ).toBe('pending_multipart');

    const expired = await repo.findExpired({ limit: 1 });
    expect(expired.serverTime).toEqual(now);
    expect(expired.items).toHaveLength(1);
    expect(expired.nextCursor).toEqual({ expiredTime: now, id: id1 });

    const prefix = await repo.findKeysByPrefix({ bucketName: 'b', prefix: 'a_1/b%2/' });
    expect(prefix).toEqual({ keys: ['a_1/b%2/f.txt'] });

    const multiPrefix = await repo.findKeysByPrefix({
      bucketName: 'b',
      prefix: ['a_1/b%2/', 'a_1/c/'],
      afterKey: 'a_1/b%2/a',
      limit: 2
    });
    expect(multiPrefix).toEqual({ keys: ['a_1/b%2/f.txt'] });
    const multiPrefixSql = queries[queries.length - 1]?.sql ?? '';
    expect(multiPrefixSql).toContain(
      '((`minio_key` > ? and `minio_key` < ?) or (`minio_key` >= ? and `minio_key` < ?))'
    );

    const queryCountBeforeShortCircuit = queries.length;
    expect(
      await repo.findKeysByPrefix({
        bucketName: 'b',
        prefix: ['a_1/b%2/', 'a_1/c/'],
        afterKey: 'a_1/z/'
      })
    ).toEqual({ keys: [] });
    expect(queries.length).toBe(queryCountBeforeShortCircuit);

    const allSql = queries.map((q) => q.sql).join('\n');
    expect(allSql).toContain('UTC_TIMESTAMP(3)');
    expect(allSql).not.toContain('NOW(');
    expect(allSql).toContain('GREATEST(`expired_time`, ?)');
    expect(allSql).toContain('LEAST(`expired_time`, ?)');
  });
});

describe('S3TtlRepository MongoDB legacy index compatibility', () => {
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

describe('PR OB-2 hybrid mode real-Token transaction verification', () => {
  it('fails closed before callback on mixed OB-2 + Mongo-only repo tokens in hybrid mode and routes pure OB-2 transactions to oceanbase', async () => {
    const hybrid = await createHybridOceanBaseMongoTestHarness({
      collections: [
        s3TtlMongoCollection,
        moderationRecordMongoCollection,
        s3DownloadAliasMongoCollection,
        s3UploadSessionMongoCollection
      ],
      oceanBaseTransactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })
    });

    try {
      const accountCallback = vi.fn(async (tx) => tx.dialect);
      await expect(
        runInTransaction(accountCallback, {
          datasource: 'main',
          repos: [TeamMemberRepoToken, UserRepoToken, S3TtlRepoToken]
        })
      ).resolves.toBe('oceanbase');
      expect(accountCallback).toHaveBeenCalledTimes(1);

      const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });
      const reTrainingCallback = vi.fn(async (tx) => tx.dialect);
      await expect(
        runInTransaction(reTrainingCallback, {
          datasource: 'main',
          repos: [DatasetCollectionRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
        })
      ).resolves.toBe('oceanbase');
      expect(reTrainingCallback).toHaveBeenCalledTimes(1);

      const mixedCallback = vi.fn(async () => 'should-not-run');
      await expect(
        runInTransaction(mixedCallback, {
          datasource: 'main',
          repos: [mongoOnlyTestRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        runInTransaction(mixedCallback, {
          datasource: 'main',
          repos: [mongoOnlyTestRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
        })
      ).rejects.toThrow(/Cannot mix oceanbase-capable and mongo-only/);
      expect(mixedCallback).not.toHaveBeenCalled();

      const pureOb2Dialect = await runInTransaction(async (tx) => tx.dialect, {
        datasource: 'main',
        repos: [
          S3TtlRepoToken,
          ModerationRecordRepoToken,
          S3DownloadAliasRepoToken,
          S3UploadSessionRepoToken
        ]
      });
      expect(pureOb2Dialect).toBe('oceanbase');
    } finally {
      await hybrid.close();
    }
  });

  it('routes mixed production repo tokens cleanly to mongo when runtime primary dialect is mongo', async () => {
    const mongo = await createMongoTestHarness({
      collections: [s3TtlMongoCollection]
    });

    try {
      const accountDialect = await runInTransaction(async (tx) => tx.dialect, {
        datasource: 'main',
        repos: [TeamMemberRepoToken, UserRepoToken, S3TtlRepoToken]
      });
      expect(accountDialect).toBe('mongo');

      const reTrainingDialect = await runInTransaction(async (tx) => tx.dialect, {
        datasource: 'main',
        repos: [DatasetCollectionRepoToken, UsageRepoToken, UsageItemRepoToken, S3TtlRepoToken]
      });
      expect(reTrainingDialect).toBe('mongo');
    } finally {
      await mongo.close();
    }
  });
});
