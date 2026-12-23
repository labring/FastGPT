import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
  getCurrentMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { S3DownloadAliasRepoToken } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo';
import {
  S3DownloadAliasCollectionName,
  s3DownloadAliasMongoCollection,
  type S3DownloadAliasMongoDoc
} from '../../../../db/repos/s3DownloadAlias/mongo/schema';
import {
  S3_DOWNLOAD_ALIAS_OCEANBASE_DDL,
  S3DownloadAliasTableName,
  type S3DownloadAliasDatabase
} from '../../../../db/repos/s3DownloadAlias/oceanbase/table';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION = {
  _id: 1,
  aliasId: 1,
  aliasKey: 1,
  bucketName: 1,
  objectKey: 1,
  filename: 1,
  responseContentType: 1,
  createTime: 1,
  updateTime: 1,
  lastIssuedAt: 1,
  purgeAt: 1,
  disabledAt: 1
} as const;

const makeAliasKey = (seed: string) => seed.padEnd(64, '0').slice(0, 64);

const getCurrentServerNow = async (dialect: ContractBackendContext['dialect']): Promise<Date> => {
  if (dialect === 'mongo') {
    return getCurrentMongoServerTime(s3DownloadAliasMongoCollection);
  }
  const db = getOceanBaseExecutor({ datasource: 'main' });
  const row = await db
    .selectNoFrom(() => sql<Date>`UTC_TIMESTAMP(3)`.as('db_now'))
    .executeTakeFirstOrThrow();
  return row.db_now;
};

describe('S3DownloadAliasRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and nullable-safe unique keys', () => {
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `s3_download_aliases`'
    );
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain('`alias_id` VARCHAR(128) NOT NULL');
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain('`alias_key` VARCHAR(128) NOT NULL');
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain('`purge_at` DATETIME(3) NOT NULL');
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_s3_da_alias_id` (`alias_id`)'
    );
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_s3_da_alias_key` (`alias_key`)'
    );
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain('KEY `fg_s3_da_purge_at` (`purge_at`)');
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain(
      'KEY `fg_s3_da_bucket_obj` (`bucket_name`, `object_key`)'
    );
    expect(S3_DOWNLOAD_ALIAS_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('registers both mongo and oceanbase backends when OceanBase tables & DDLs are configured', () => {
    const backends = createContractBackends({
      mongoCollections: [s3DownloadAliasMongoCollection],
      oceanBaseTables: [S3DownloadAliasTableName],
      oceanBaseDdls: [S3_DOWNLOAD_ALIAS_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles UTC_TIMESTAMP(3) TTL predicates, GREATEST leases, expired preemption, and isolates corrupted rows (L0)', async () => {
    const now = new Date('2026-12-15T10:00:00.123Z');
    const purgeAt = new Date('2026-12-15T11:00:00.123Z');
    const validId = createEntityId();
    const preemptedId = createEntityId();
    const validRow = {
      _id: validId,
      alias_id: 'l0-alias-1',
      alias_key: makeAliasKey('l0-valid'),
      bucket_name: 'fastgpt-private',
      object_key: 'chat/a.txt',
      filename: null,
      response_content_type: null,
      create_time: now,
      update_time: now,
      last_issued_at: now,
      purge_at: purgeAt,
      disabled_at: null
    };
    const corruptedRow = {
      ...validRow,
      _id: 'bad-id',
      alias_id: 'l0-corrupted',
      alias_key: makeAliasKey('l0-bad')
    };

    const { db, queries } = createMockOceanBaseKysely((q) => {
      const normalized = q.sql.toLowerCase();
      if (normalized.startsWith('update `s3_download_aliases`')) {
        if (normalized.includes('`purge_at` <= utc_timestamp(3)')) {
          return {
            rows: [],
            numAffectedRows: q.parameters[0] === 'l0-preempt-new' ? 1n : 0n
          };
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized.startsWith('insert into `s3_download_aliases`')) {
        if (q.parameters.includes('l0-duplicate-alias')) {
          throw Object.assign(new Error("Duplicate entry for key 'fg_s3_da_alias_id'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized === 'select utc_timestamp(3) as now_utc') {
        return { rows: [{ now_utc: now }] };
      }
      if (normalized.includes('where `alias_id` = ?')) {
        const aliasId = q.parameters[0];
        if (aliasId === 'l0-corrupted') {
          return { rows: [corruptedRow] };
        }
        if (aliasId === 'l0-alias-1') {
          return { rows: [validRow] };
        }
        return { rows: [] };
      }
      if (normalized.includes('where `alias_key` = ?')) {
        return {
          rows: [
            {
              ...validRow,
              _id: preemptedId,
              alias_id: 'l0-preempt-new',
              alias_key: makeAliasKey('l0-preempt')
            }
          ]
        };
      }
      if (normalized.includes('left join `s3_download_aliases`')) {
        if (q.parameters.includes(makeAliasKey('l0-valid'))) {
          return {
            rows: [
              { ...validRow, __db_now: now },
              { ...corruptedRow, __db_now: now }
            ]
          };
        }
        return {
          rows: [
            {
              __db_now: now,
              _id: null,
              alias_id: null,
              alias_key: null,
              bucket_name: null,
              object_key: null,
              filename: null,
              response_content_type: null,
              create_time: null,
              update_time: null,
              last_issued_at: null,
              purge_at: null,
              disabled_at: null
            }
          ]
        };
      }
      if (normalized.includes('where `alias_key` in')) {
        return { rows: [] };
      }
      if (normalized.startsWith('delete from `s3_download_aliases`')) {
        return { rows: [], numAffectedRows: 2n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(S3DownloadAliasRepoToken);

    const created = await repo.createMany({
      items: [
        {
          aliasId: 'l0-preempt-new',
          aliasKey: makeAliasKey('l0-preempt'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/preempt.txt',
          lastIssuedAt: now,
          purgeAt
        },
        {
          aliasId: 'l0-fresh',
          aliasKey: makeAliasKey('l0-fresh'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/fresh.txt',
          lastIssuedAt: now,
          purgeAt
        }
      ]
    });
    expect(created[0]?._id).toBe(preemptedId);
    expect(created[1]?.aliasId).toBe('l0-fresh');

    const single = await repo.findByAliasId({ aliasId: 'l0-alias-1' });
    expect(single).toEqual({
      _id: validId,
      aliasId: 'l0-alias-1',
      aliasKey: makeAliasKey('l0-valid'),
      bucketName: 'fastgpt-private',
      objectKey: 'chat/a.txt',
      filename: undefined,
      responseContentType: undefined,
      createTime: now,
      updateTime: now,
      lastIssuedAt: now,
      purgeAt,
      disabledAt: undefined
    });

    await expect(repo.findByAliasId({ aliasId: 'l0-corrupted' })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    const batch = await repo.findByAliasKeysWithServerTime({
      aliasKeys: [makeAliasKey('l0-valid'), makeAliasKey('l0-bad')]
    });
    expect(batch.serverTime).toEqual(now);
    expect(batch.items).toHaveLength(1);
    expect(batch.items[0]?._id).toBe(validId);

    // 非空全部未命中时也必须保持单条 CTE + LEFT JOIN SQL 往返且返回同源服务端时间，禁止回落二次查钟。
    const queryCountBeforeAllMiss = queries.length;
    const allMissBatch = await repo.findByAliasKeysWithServerTime({
      aliasKeys: [makeAliasKey('l0-miss-1'), makeAliasKey('l0-miss-2')]
    });
    expect(queries.length - queryCountBeforeAllMiss).toBe(1);
    expect(allMissBatch).toEqual({ items: [], serverTime: now });

    // 多分片批次首片通过 CTE 取回 serverTime，后续分片复用该基准时间过滤 purge_at 且不额外查钟。
    const queryCountBeforeMultiChunk = queries.length;
    const multiChunkKeys = Array.from({ length: 501 }, (_, idx) =>
      makeAliasKey(`l0-chunk-${String(idx).padStart(4, '0')}`)
    );
    const multiChunkBatch = await repo.findByAliasKeysWithServerTime({
      aliasKeys: multiChunkKeys
    });
    expect(queries.length - queryCountBeforeMultiChunk).toBe(2);
    expect(multiChunkBatch).toEqual({ items: [], serverTime: now });
    const followUpChunkQuery = queries[queries.length - 1];
    expect(followUpChunkQuery?.sql.toLowerCase()).toContain('where `alias_key` in');
    expect(followUpChunkQuery?.parameters[followUpChunkQuery.parameters.length - 1]).toEqual(now);

    expect(await repo.touchLeases({ items: [] })).toBeUndefined();
    expect(
      await repo.touchLeases({
        items: [{ aliasId: 'l0-alias-1', purgeAt, lastIssuedAt: now }]
      })
    ).toBeUndefined();
    expect(await repo.disableByAliasId({ aliasId: 'l0-alias-1', disabledAt: now })).toBe(true);
    expect(await repo.deleteByObjects({ bucketName: 'fastgpt-private', objectKeys: ['k'] })).toBe(
      2
    );
    expect(await repo.deleteExpiredBefore({ before: now, limit: 10 })).toBe(2);
    const serverTimeQueriesBefore = queries.filter(
      (q) => q.sql.toLowerCase() === 'select utc_timestamp(3) as now_utc'
    ).length;
    expect(await repo.deleteExpiredBefore({ limit: 10 })).toBe(2);
    expect(
      queries.filter((q) => q.sql.toLowerCase() === 'select utc_timestamp(3) as now_utc')
    ).toHaveLength(serverTimeQueriesBefore + 1);
    const lastDeleteQuery = queries.at(-1);
    expect(lastDeleteQuery?.sql.toLowerCase()).toContain('delete from `s3_download_aliases`');
    expect(lastDeleteQuery?.parameters[0]).toEqual(now);

    await expect(
      repo.createMany({
        items: [
          {
            aliasId: 'l0-duplicate-alias',
            aliasKey: makeAliasKey('l0-dup'),
            bucketName: 'fastgpt-private',
            objectKey: 'chat/dup.txt',
            lastIssuedAt: now,
            purgeAt
          }
        ]
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const allSql = queries.map((q) => q.sql).join('\n');
    expect(allSql).toContain('UTC_TIMESTAMP(3)');
    expect(allSql).not.toContain('NOW(');
    expect(allSql).toContain('GREATEST(`purge_at`, ?)');
    expect(allSql).toContain('`purge_at` > UTC_TIMESTAMP(3)');
  });
});

describe('S3DownloadAliasRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [s3DownloadAliasMongoCollection],
    oceanBaseTables: [S3DownloadAliasTableName],
    oceanBaseDdls: [S3_DOWNLOAD_ALIAS_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(S3DownloadAliasRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 60_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('normalizes IDs, dates, optional nulls, defaults timestamps to lastIssuedAt, and enforces server-clock active reads', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const createTime = new Date('2026-11-30T08:00:00.123Z');
        const updateTime = new Date('2026-11-30T08:01:00.123Z');
        const lastIssuedAt = new Date('2026-11-30T08:02:00.123Z');
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const freshPurgeAt = new Date(serverNow.getTime() + 24 * 60 * 60 * 1000);

        expect(await repo.createMany({ items: [] })).toEqual([]);

        const [created, defaulted, expired] = await repo.createMany({
          items: [
            {
              aliasId: 'alias-crud-1',
              aliasKey: makeAliasKey('crud1'),
              bucketName: 'fastgpt-private',
              objectKey: 'dataset/team-1/file.pdf',
              filename: 'file.pdf',
              responseContentType: 'application/pdf',
              createTime,
              updateTime,
              lastIssuedAt,
              purgeAt: freshPurgeAt
            },
            {
              aliasId: 'alias-default-ts',
              aliasKey: makeAliasKey('defaultts'),
              bucketName: 'fastgpt-private',
              objectKey: 'dataset/team-1/default.bin',
              lastIssuedAt,
              purgeAt: freshPurgeAt
            },
            {
              aliasId: 'alias-ttl-expired',
              aliasKey: makeAliasKey('ttlexp'),
              bucketName: 'fastgpt-private',
              objectKey: 'ttl/expired.txt',
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });

        expect(created!._id).toMatch(/^[0-9a-f]{24}$/);
        expect(created).toEqual({
          _id: created!._id,
          aliasId: 'alias-crud-1',
          aliasKey: makeAliasKey('crud1'),
          bucketName: 'fastgpt-private',
          objectKey: 'dataset/team-1/file.pdf',
          filename: 'file.pdf',
          responseContentType: 'application/pdf',
          createTime,
          updateTime,
          lastIssuedAt,
          purgeAt: freshPurgeAt,
          disabledAt: undefined
        });
        // 省略 createTime/updateTime 时对齐 lastIssuedAt，不产生额外时间偏差
        expect(defaulted!.createTime).toEqual(lastIssuedAt);
        expect(defaulted!.updateTime).toEqual(lastIssuedAt);
        expect(expired!._id).toMatch(/^[0-9a-f]{24}$/);

        // findByAliasId / findByAliasKeysWithServerTime 始终按数据库服务端时钟判活
        expect(await repo.findByAliasId({ aliasId: 'alias-ttl-expired' })).toBeNull();
        expect(await repo.findByAliasId({ aliasId: 'alias-crud-1' })).toEqual(created);
        expect(await repo.findByAliasId({ aliasId: 'missing-alias' })).toBeNull();

        const emptyLookup = await repo.findByAliasKeysWithServerTime({ aliasKeys: [] });
        expect(emptyLookup.items).toEqual([]);
        expect(emptyLookup.serverTime).toBeInstanceOf(Date);

        const missLookup = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [makeAliasKey('ttlmiss')]
        });
        expect(missLookup.items).toEqual([]);
        expect(
          Math.abs(
            missLookup.serverTime.getTime() - (await getCurrentServerNow(ctx.dialect)).getTime()
          )
        ).toBeLessThan(10_000);

        const batchLookup = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [
            makeAliasKey('crud1'),
            makeAliasKey('crud1'),
            makeAliasKey('ttlexp'),
            makeAliasKey('missing')
          ]
        });
        expect(batchLookup.items).toEqual([created]);
        expect(batchLookup.serverTime).toBeInstanceOf(Date);

        // 历史原始行携带 null 可选字段时在 MongoDB 与 OceanBase 中均安全归一化为 undefined。
        const legacyId = createEntityId();
        const legacyBaseTime = new Date('2026-11-30T07:00:00.000Z');
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3DownloadAliasCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  aliasId: 'alias-legacy-1',
                  aliasKey: makeAliasKey('legacy1'),
                  bucketName: 'fastgpt-private',
                  objectKey: 'dataset/team-1/legacy.txt',
                  filename: null,
                  responseContentType: null,
                  createTime: legacyBaseTime,
                  updateTime: legacyBaseTime,
                  lastIssuedAt: legacyBaseTime,
                  purgeAt: freshPurgeAt,
                  disabledAt: null
                }
              }
            : {
                table: S3DownloadAliasTableName,
                row: {
                  _id: legacyId,
                  alias_id: 'alias-legacy-1',
                  alias_key: makeAliasKey('legacy1'),
                  bucket_name: 'fastgpt-private',
                  object_key: 'dataset/team-1/legacy.txt',
                  filename: null,
                  response_content_type: null,
                  create_time: legacyBaseTime,
                  update_time: legacyBaseTime,
                  last_issued_at: legacyBaseTime,
                  purge_at: freshPurgeAt,
                  disabled_at: null
                }
              }
        );

        expect(await repo.findByAliasId({ aliasId: 'alias-legacy-1' })).toEqual({
          _id: legacyId,
          aliasId: 'alias-legacy-1',
          aliasKey: makeAliasKey('legacy1'),
          bucketName: 'fastgpt-private',
          objectKey: 'dataset/team-1/legacy.txt',
          filename: undefined,
          responseContentType: undefined,
          createTime: legacyBaseTime,
          updateTime: legacyBaseTime,
          lastIssuedAt: legacyBaseTime,
          purgeAt: freshPurgeAt,
          disabledAt: undefined
        });
      });

      it('fails fast on corrupted single rows and warns & skips on batch queries', async () => {
        const now = new Date();
        const futurePurge = new Date(now.getTime() + 60 * 60 * 1000);

        const [valid] = await repo.createMany({
          items: [
            {
              aliasId: 'alias-valid',
              aliasKey: makeAliasKey('valid'),
              bucketName: 'fastgpt-private',
              objectKey: 'shared/object.png',
              lastIssuedAt: now,
              purgeAt: futurePurge
            }
          ]
        });

        const corruptedLookupKeys: string[] = [];
        if (ctx.dialect === 'mongo') {
          const badDateId = createEntityId();
          await ctx.insertRawRow({
            table: S3DownloadAliasCollectionName,
            row: {
              _id: new Types.ObjectId(badDateId),
              aliasId: 'alias-bad-date',
              aliasKey: makeAliasKey('baddate'),
              bucketName: 'fastgpt-private',
              objectKey: 'shared/object.png',
              createTime: null,
              updateTime: now,
              lastIssuedAt: now,
              purgeAt: futurePurge
            }
          });

          const badEmptyDisabledAtId = createEntityId();
          await ctx.insertRawRow({
            table: S3DownloadAliasCollectionName,
            row: {
              _id: new Types.ObjectId(badEmptyDisabledAtId),
              aliasId: 'alias-bad-disabled',
              aliasKey: makeAliasKey('baddisabled'),
              bucketName: 'fastgpt-private',
              objectKey: 'shared/object.png',
              createTime: now,
              updateTime: now,
              lastIssuedAt: now,
              purgeAt: futurePurge,
              disabledAt: ''
            }
          });

          const badAliasIdDocId = createEntityId();
          await ctx.insertRawRow({
            table: S3DownloadAliasCollectionName,
            row: {
              _id: new Types.ObjectId(badAliasIdDocId),
              aliasId: '',
              aliasKey: makeAliasKey('badaliasid'),
              bucketName: 'fastgpt-private',
              objectKey: 'shared/object.png',
              createTime: now,
              updateTime: now,
              lastIssuedAt: now,
              purgeAt: futurePurge
            }
          });

          // ISO 字符串 purgeAt 无法参与 BSON Date 过滤与 TTL 索引，单行查询必须按损坏行 fail-fast 报错
          const badStringPurgeId = createEntityId();
          await ctx.insertRawRow({
            table: S3DownloadAliasCollectionName,
            row: {
              _id: new Types.ObjectId(badStringPurgeId),
              aliasId: 'alias-string-purge',
              aliasKey: makeAliasKey('stringpurge'),
              bucketName: 'fastgpt-private',
              objectKey: 'shared/object.png',
              createTime: now,
              updateTime: now,
              lastIssuedAt: now,
              purgeAt: futurePurge.toISOString()
            }
          });

          await expect(repo.findByAliasId({ aliasId: 'alias-bad-date' })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findByAliasId({ aliasId: 'alias-bad-disabled' })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          await expect(repo.findByAliasId({ aliasId: '' })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findByAliasId({ aliasId: 'alias-string-purge' })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          corruptedLookupKeys.push(
            makeAliasKey('baddate'),
            makeAliasKey('baddisabled'),
            makeAliasKey('badaliasid'),
            makeAliasKey('stringpurge')
          );
        } else {
          await ctx.insertRawRow({
            table: S3DownloadAliasTableName,
            row: {
              _id: 'corrupted-entity-id',
              alias_id: 'alias-bad-entity',
              alias_key: makeAliasKey('ob_badentity'),
              bucket_name: 'fastgpt-private',
              object_key: 'shared/object.png',
              filename: null,
              response_content_type: null,
              create_time: now,
              update_time: now,
              last_issued_at: now,
              purge_at: futurePurge,
              disabled_at: null
            }
          });
          await ctx.insertRawRow({
            table: S3DownloadAliasTableName,
            row: {
              _id: createEntityId(),
              alias_id: '',
              alias_key: makeAliasKey('ob_badaliasid'),
              bucket_name: 'fastgpt-private',
              object_key: 'shared/object.png',
              filename: null,
              response_content_type: null,
              create_time: now,
              update_time: now,
              last_issued_at: now,
              purge_at: futurePurge,
              disabled_at: null
            }
          });
          await ctx.insertRawRow({
            table: S3DownloadAliasTableName,
            row: {
              _id: createEntityId(),
              alias_id: 'alias-bad-filename',
              alias_key: makeAliasKey('ob_badfilename'),
              bucket_name: 'fastgpt-private',
              object_key: 'shared/object.png',
              filename: '',
              response_content_type: null,
              create_time: now,
              update_time: now,
              last_issued_at: now,
              purge_at: futurePurge,
              disabled_at: null
            }
          });

          await expect(repo.findByAliasId({ aliasId: 'alias-bad-entity' })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(repo.findByAliasId({ aliasId: '' })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findByAliasId({ aliasId: 'alias-bad-filename' })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);

          corruptedLookupKeys.push(
            makeAliasKey('ob_badentity'),
            makeAliasKey('ob_badaliasid'),
            makeAliasKey('ob_badfilename')
          );
        }

        const batch = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [valid!.aliasKey, ...corruptedLookupKeys]
        });
        expect(batch.items).toEqual([valid]);
      });

      it('preempts expired aliasKey rows via DB server clock preserving _id, clearing stale metadata, preventing skewed-clock preemption, and guarding $literal strings', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);
        const skewedHostNow = new Date(serverNow.getTime() + 2 * 60 * 1000);
        const nearFuturePurgeAt = new Date(serverNow.getTime() + 60 * 1000);

        // 1. 宿主机时钟拨快 2 分钟时，库内未过期行（purgeAt > dbNow）绝不可被提前抢占
        const [nearFutureRow] = await repo.createMany({
          items: [
            {
              aliasId: 'skew-protected-alias-id',
              aliasKey: makeAliasKey('skewguard'),
              bucketName: 'fastgpt-private',
              objectKey: 'skew/protected.pdf',
              lastIssuedAt: serverNow,
              purgeAt: nearFuturePurgeAt
            }
          ]
        });
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'skew-attacker-alias-id',
                aliasKey: nearFutureRow!.aliasKey,
                bucketName: 'fastgpt-private',
                objectKey: 'skew/protected.pdf',
                lastIssuedAt: skewedHostNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect(await repo.findByAliasId({ aliasId: nearFutureRow!.aliasId })).toEqual(
          nearFutureRow
        );

        // 2. 过期行原子抢占：保留 _id 并彻底清理省略的可选字段
        const [expiredRow] = await repo.createMany({
          items: [
            {
              aliasId: 'old-expired-alias-id',
              aliasKey: makeAliasKey('preempt1'),
              bucketName: 'fastgpt-private',
              objectKey: 'old/file.pdf',
              filename: 'old-stale.pdf',
              responseContentType: 'application/pdf',
              lastIssuedAt: new Date(serverNow.getTime() - 5_000),
              purgeAt: expiredPurgeAt,
              disabledAt: new Date(serverNow.getTime() - 1_000)
            }
          ]
        });
        const [preempted] = await repo.createMany({
          items: [
            {
              aliasId: 'new-preempted-alias-id',
              aliasKey: makeAliasKey('preempt1'),
              bucketName: 'fastgpt-private',
              objectKey: 'new/file-no-meta.bin',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          ]
        });
        expect(preempted!._id).toBe(expiredRow!._id);
        expect(preempted!.aliasId).toBe('new-preempted-alias-id');
        expect(preempted!.objectKey).toBe('new/file-no-meta.bin');
        expect(preempted!.filename).toBeUndefined();
        expect(preempted!.responseContentType).toBeUndefined();
        expect(preempted!.disabledAt).toBeUndefined();
        expect(preempted!.purgeAt).toEqual(activePurgeAt);

        // 3. `$` 前缀字符串在聚合更新管道抢占中必须按字面值保存
        const [literalSeed] = await repo.createMany({
          items: [
            {
              aliasId: 'literal-old-alias',
              aliasKey: makeAliasKey('literalpreempt'),
              bucketName: 'fastgpt-private',
              objectKey: 'literal/old.txt',
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });
        const [literalPreempted] = await repo.createMany({
          items: [
            {
              aliasId: '$aliasKey',
              aliasKey: literalSeed!.aliasKey,
              bucketName: '$purgeAt',
              objectKey: '$$NOW/file.txt',
              filename: '$disabledAt.txt',
              responseContentType: '$bucketName',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          ]
        });
        expect(literalPreempted!._id).toBe(literalSeed!._id);
        expect(literalPreempted!.aliasId).toBe('$aliasKey');
        expect(literalPreempted!.bucketName).toBe('$purgeAt');
        expect(literalPreempted!.objectKey).toBe('$$NOW/file.txt');
        expect(literalPreempted!.filename).toBe('$disabledAt.txt');
        expect(literalPreempted!.responseContentType).toBe('$bucketName');

        // 4. 混合批次 [新行0, 过期抢占行1, 新行2]
        const [expiredBoundary] = await repo.createMany({
          items: [
            {
              aliasId: 'old-boundary-alias-id',
              aliasKey: makeAliasKey('preempt2'),
              bucketName: 'fastgpt-private',
              objectKey: 'old/boundary.txt',
              filename: 'stale.txt',
              disabledAt: serverNow,
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });
        const batchCreated = await repo.createMany({
          items: [
            {
              aliasId: 'fresh-batch-0',
              aliasKey: makeAliasKey('batch0'),
              bucketName: 'fastgpt-private',
              objectKey: 'batch/0.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            {
              aliasId: 'new-boundary-alias-id',
              aliasKey: makeAliasKey('preempt2'),
              bucketName: 'fastgpt-private',
              objectKey: 'new/boundary.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            {
              aliasId: 'fresh-batch-2',
              aliasKey: makeAliasKey('batch2'),
              bucketName: 'fastgpt-private',
              objectKey: 'batch/2.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            }
          ]
        });
        expect(batchCreated.map((row) => row.aliasId)).toEqual([
          'fresh-batch-0',
          'new-boundary-alias-id',
          'fresh-batch-2'
        ]);
        expect(batchCreated[1]?._id).toBe(expiredBoundary!._id);
        expect(batchCreated[1]?.filename).toBeUndefined();
        expect(batchCreated[1]?.disabledAt).toBeUndefined();

        // 5. 活跃 aliasKey 冲突与 aliasId 冲突（含抢占目标 aliasId 冲突）必须抛 DbUniqueConflictError
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'dup-active-alias-id',
                aliasKey: makeAliasKey('preempt1'),
                bucketName: 'fastgpt-private',
                objectKey: 'other/file.bin',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'new-preempted-alias-id',
                aliasKey: makeAliasKey('distinctkey'),
                bucketName: 'fastgpt-private',
                objectKey: 'other/file2.bin',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        await repo.createMany({
          items: [
            {
              aliasId: 'expired-for-alias-collision',
              aliasKey: makeAliasKey('expcollision'),
              bucketName: 'fastgpt-private',
              objectKey: 'exp/c.txt',
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'fresh-batch-0',
                aliasKey: makeAliasKey('expcollision'),
                bucketName: 'fastgpt-private',
                objectKey: 'exp/c2.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 6. 同批含活跃冲突键 A 与可抢占过期键 B 时，无论顺序 B 均先被抢占续期后再抛冲突
        for (const order of ['active-first', 'expired-first'] as const) {
          const [seededActive, seededExpired] = await repo.createMany({
            items: [
              {
                aliasId: `batch-race-active-${order}`,
                aliasKey: makeAliasKey(`racea${order}`),
                bucketName: 'fastgpt-private',
                objectKey: `race/a-${order}.bin`,
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: `batch-race-old-${order}`,
                aliasKey: makeAliasKey(`raceb${order}`),
                bucketName: 'fastgpt-private',
                objectKey: `race/b-old-${order}.bin`,
                lastIssuedAt: serverNow,
                purgeAt: expiredPurgeAt
              }
            ]
          });

          const batchActiveArg = {
            aliasId: `batch-race-dup-${order}`,
            aliasKey: seededActive!.aliasKey,
            bucketName: 'fastgpt-private',
            objectKey: `race/a-dup-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          };
          const batchExpiredArg = {
            aliasId: `batch-race-new-${order}`,
            aliasKey: seededExpired!.aliasKey,
            bucketName: 'fastgpt-private',
            objectKey: `race/b-new-${order}.bin`,
            lastIssuedAt: serverNow,
            purgeAt: activePurgeAt
          };
          const batchItems =
            order === 'active-first'
              ? [batchActiveArg, batchExpiredArg]
              : [batchExpiredArg, batchActiveArg];

          await expect(repo.createMany({ items: batchItems })).rejects.toBeInstanceOf(
            DbUniqueConflictError
          );

          const { items: recovered } = await repo.findByAliasKeysWithServerTime({
            aliasKeys: [seededActive!.aliasKey, seededExpired!.aliasKey]
          });
          expect(recovered).toHaveLength(2);
          const recoveredB = recovered.find((row) => row.aliasKey === seededExpired!.aliasKey);
          expect(recoveredB?._id).toBe(seededExpired!._id);
          expect(recoveredB?.aliasId).toBe(batchExpiredArg.aliasId);
          expect(recoveredB?.purgeAt).toEqual(activePurgeAt);
        }

        // 7. 先发生唯一键冲突、后续抢占遇到系统异常时不得被前序冲突吞掉
        if (getDbRuntime().dialect === 'mongo') {
          const [activeConflictSeed] = await repo.createMany({
            items: [
              {
                aliasId: 'conflict-before-error-active',
                aliasKey: makeAliasKey('conflictbeforeerr_a'),
                bucketName: 'fastgpt-private',
                objectKey: 'race/conflict-before-err-a.bin',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'conflict-before-error-expired',
                aliasKey: makeAliasKey('conflictbeforeerr_b'),
                bucketName: 'fastgpt-private',
                objectKey: 'race/conflict-before-err-b.bin',
                lastIssuedAt: serverNow,
                purgeAt: expiredPurgeAt
              }
            ]
          });

          const boundModel = getDbRuntime().bindMongoModel<
            S3DownloadAliasMongoDoc,
            Model<S3DownloadAliasMongoDoc>
          >(s3DownloadAliasMongoCollection);
          const originalFindOneAndUpdate = boundModel.findOneAndUpdate.bind(boundModel);
          let preemptCalls = 0;
          const preemptSpy = vi
            .spyOn(boundModel, 'findOneAndUpdate')
            .mockImplementation((...args: Parameters<typeof boundModel.findOneAndUpdate>) => {
              preemptCalls += 1;
              if (preemptCalls === 2) {
                throw new Error('simulated network disconnect');
              }
              return originalFindOneAndUpdate(...args);
            });

          try {
            await expect(
              repo.createMany({
                items: [
                  {
                    aliasId: 'conflict-before-error-dup',
                    aliasKey: activeConflictSeed!.aliasKey,
                    bucketName: 'fastgpt-private',
                    objectKey: 'race/conflict-before-err-dup.bin',
                    lastIssuedAt: serverNow,
                    purgeAt: activePurgeAt
                  },
                  {
                    aliasId: 'conflict-before-error-renew',
                    aliasKey: makeAliasKey('conflictbeforeerr_b'),
                    bucketName: 'fastgpt-private',
                    objectKey: 'race/conflict-before-err-renew.bin',
                    lastIssuedAt: serverNow,
                    purgeAt: activePurgeAt
                  }
                ]
              })
            ).rejects.toThrow('simulated network disconnect');
            expect(preemptCalls).toBe(2);
          } finally {
            preemptSpy.mockRestore();
          }
        }
      });

      it('persists non-conflicting fresh items on non-transactional createMany DbUniqueConflictError (ordered: false parity)', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        const [seededActive, seededExpired] = await repo.createMany({
          items: [
            {
              aliasId: 'partial-active-seed',
              aliasKey: makeAliasKey('partialactive'),
              bucketName: 'fastgpt-private',
              objectKey: 'partial/active.txt',
              lastIssuedAt: serverNow,
              purgeAt: activePurgeAt
            },
            {
              aliasId: 'partial-expired-seed',
              aliasKey: makeAliasKey('partialexpired'),
              bucketName: 'fastgpt-private',
              objectKey: 'partial/expired.txt',
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });

        // 1. 非事务批包含 [新行前, 活跃冲突行, 新行后]：抛 DbUniqueConflictError，同时前后非冲突新行均已落库
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'partial-fresh-before',
                aliasKey: makeAliasKey('partialfreshbefore'),
                bucketName: 'fastgpt-private',
                objectKey: 'partial/fresh-before.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'partial-dup-attempt',
                aliasKey: seededActive!.aliasKey,
                bucketName: 'fastgpt-private',
                objectKey: 'partial/dup.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'partial-fresh-after',
                aliasKey: makeAliasKey('partialfreshafter'),
                bucketName: 'fastgpt-private',
                objectKey: 'partial/fresh-after.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const persistedFresh = await repo.findByAliasKeysWithServerTime({
          aliasKeys: [makeAliasKey('partialfreshbefore'), makeAliasKey('partialfreshafter')]
        });
        expect(persistedFresh.items.map((item) => item.aliasId).sort()).toEqual([
          'partial-fresh-after',
          'partial-fresh-before'
        ]);

        // 2. 过期行抢占遇到 aliasId 冲突后，同批后续全新项仍可独立落库并最终抛 DbUniqueConflictError
        await expect(
          repo.createMany({
            items: [
              {
                aliasId: 'partial-active-seed',
                aliasKey: seededExpired!.aliasKey,
                bucketName: 'fastgpt-private',
                objectKey: 'partial/preempt-aliasid-dup.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'partial-fresh-after-preempt-err',
                aliasKey: makeAliasKey('partialfreshpreempt'),
                bucketName: 'fastgpt-private',
                objectKey: 'partial/fresh-after-preempt.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(
          (await repo.findByAliasId({ aliasId: 'partial-fresh-after-preempt-err' }))?.aliasId
        ).toBe('partial-fresh-after-preempt-err');
      });

      it('supports monotonic $max lease touches, disableByAliasId, and bucket-isolated object deletions', async () => {
        const now = new Date();
        const t0 = new Date(now.getTime() + 30 * 60 * 1000);
        const tOlder = new Date(now.getTime() + 15 * 60 * 1000);
        const tNewer = new Date(now.getTime() + 90 * 60 * 1000);
        const reissuedAt = new Date(now.getTime() + 5_000);

        const [a1, a2] = await repo.createMany({
          items: [
            {
              aliasId: 'lease-1',
              aliasKey: makeAliasKey('lease1'),
              bucketName: 'fastgpt-private',
              objectKey: 'obj/a.txt',
              lastIssuedAt: now,
              purgeAt: t0
            },
            {
              aliasId: 'lease-2',
              aliasKey: makeAliasKey('lease2'),
              bucketName: 'fastgpt-private',
              objectKey: 'obj/b.txt',
              lastIssuedAt: now,
              purgeAt: t0
            },
            {
              aliasId: 'other-bucket-same-key',
              aliasKey: makeAliasKey('otherbucket'),
              bucketName: 'fastgpt-public',
              objectKey: 'obj/a.txt',
              lastIssuedAt: now,
              purgeAt: t0
            }
          ]
        });

        expect(await repo.touchLeases({ items: [] })).toBeUndefined();
        expect(
          await repo.touchLeases({
            items: [
              { aliasId: a1!.aliasId, purgeAt: tNewer, lastIssuedAt: reissuedAt },
              { aliasId: a2!.aliasId, purgeAt: tOlder, lastIssuedAt: reissuedAt }
            ]
          })
        ).toBeUndefined();
        // 幂等续租（purgeAt 与 lastIssuedAt 均未变更）保持幂等无异常
        expect(
          await repo.touchLeases({
            items: [{ aliasId: a1!.aliasId, purgeAt: tNewer, lastIssuedAt: reissuedAt }]
          })
        ).toBeUndefined();

        const afterTouch1 = await repo.findByAliasId({ aliasId: a1!.aliasId });
        const afterTouch2 = await repo.findByAliasId({ aliasId: a2!.aliasId });
        expect(afterTouch1?.purgeAt).toEqual(tNewer);
        expect(afterTouch1?.lastIssuedAt).toEqual(reissuedAt);
        expect(afterTouch1?.updateTime).toEqual(reissuedAt);
        expect(afterTouch2?.purgeAt).toEqual(t0);
        expect(afterTouch2?.lastIssuedAt).toEqual(reissuedAt);

        // 已过期但尚未物理清理的别名禁止通过 touchLeases 续租复活
        const currentServerNow = await getCurrentServerNow(ctx.dialect);
        const expiredAliasPurgeAt = new Date(currentServerNow.getTime() - 2_000);
        const expiredAliasIssuedAt = new Date(currentServerNow.getTime() - 10_000);
        await repo.createMany({
          items: [
            {
              aliasId: 'expired-touch-alias',
              aliasKey: makeAliasKey('expired-touch'),
              bucketName: 'fastgpt-private',
              objectKey: 'obj/expired-touch.txt',
              lastIssuedAt: expiredAliasIssuedAt,
              purgeAt: expiredAliasPurgeAt
            }
          ]
        });
        expect(
          await repo.touchLeases({
            items: [
              {
                aliasId: 'expired-touch-alias',
                purgeAt: new Date(currentServerNow.getTime() + 60 * 60 * 1000),
                lastIssuedAt: new Date(currentServerNow.getTime() + 1_000)
              }
            ]
          })
        ).toBeUndefined();
        expect(
          await repo.touchLeases({
            items: [
              { aliasId: a1!.aliasId, purgeAt: tNewer, lastIssuedAt: reissuedAt },
              {
                aliasId: 'expired-touch-alias',
                purgeAt: new Date(currentServerNow.getTime() + 60 * 60 * 1000),
                lastIssuedAt: new Date(currentServerNow.getTime() + 1_000)
              },
              {
                aliasId: 'missing-touch-alias',
                purgeAt: new Date(currentServerNow.getTime() + 60 * 60 * 1000),
                lastIssuedAt: new Date(currentServerNow.getTime() + 1_000)
              }
            ]
          })
        ).toBeUndefined();
        expect(await repo.findByAliasId({ aliasId: 'expired-touch-alias' })).toBeNull();
        if (ctx.dialect === 'mongo') {
          const rawDoc = await getDbRuntime()
            .bindMongoModel<
              S3DownloadAliasMongoDoc,
              Model<S3DownloadAliasMongoDoc>
            >(s3DownloadAliasMongoCollection)
            .collection.findOne({ aliasId: 'expired-touch-alias' });
          expect(rawDoc?.purgeAt).toEqual(expiredAliasPurgeAt);
          expect(rawDoc?.lastIssuedAt).toEqual(expiredAliasIssuedAt);
        } else {
          const rawRow = await getOceanBaseExecutor<S3DownloadAliasDatabase>({ datasource: 'main' })
            .selectFrom(S3DownloadAliasTableName)
            .select(['purge_at', 'last_issued_at'])
            .where('alias_id', '=', 'expired-touch-alias')
            .executeTakeFirstOrThrow();
          expect(rawRow.purge_at).toEqual(expiredAliasPurgeAt);
          expect(rawRow.last_issued_at).toEqual(expiredAliasIssuedAt);
        }

        const disabledAt = new Date(now.getTime() + 10_000);
        expect(await repo.disableByAliasId({ aliasId: a1!.aliasId, disabledAt })).toBe(true);
        expect(await repo.disableByAliasId({ aliasId: 'missing-alias', disabledAt })).toBe(false);
        const disabledDoc = await repo.findByAliasId({ aliasId: a1!.aliasId });
        expect(disabledDoc?.disabledAt).toEqual(disabledAt);
        expect(disabledDoc?.updateTime).toEqual(disabledAt);

        // 按 bucket + objectKeys 隔离删除
        expect(await repo.deleteByObjects({ bucketName: 'fastgpt-private', objectKeys: [] })).toBe(
          0
        );
        expect(
          await repo.deleteByObjects({
            bucketName: 'fastgpt-private',
            objectKeys: ['obj/a.txt', 'obj/b.txt', 'obj/b.txt', 'obj/missing.txt']
          })
        ).toBe(2);
        expect(await repo.findByAliasId({ aliasId: a1!.aliasId })).toBeNull();
        expect(await repo.findByAliasId({ aliasId: a2!.aliasId })).toBeNull();
        expect(await repo.findByAliasId({ aliasId: 'other-bucket-same-key' })).not.toBeNull();
      });

      it('commits with ordered afterCommit hooks, handles expired preemption inside tx safely, and rolls back cleanly', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        const [expiredDoc] = await repo.createMany({
          items: [
            {
              aliasId: 'tx-old-alias',
              aliasKey: makeAliasKey('txpreempt'),
              bucketName: 'fastgpt-private',
              objectKey: 'tx/old.txt',
              filename: 'old.txt',
              disabledAt: serverNow,
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });

        const events: string[] = [];
        const committed = await runInTransaction(async (tx) => {
          const [preempted, fresh] = await repo.createMany({
            items: [
              {
                aliasId: 'tx-new-alias',
                aliasKey: makeAliasKey('txpreempt'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/new.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'tx-fresh-alias',
                aliasKey: makeAliasKey('txfresh'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/fresh.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ],
            tx
          });

          tx.afterCommit(() => {
            events.push(`preempted:${preempted!._id}:${preempted!.aliasId}`);
          });
          tx.afterCommit(() => {
            events.push(`fresh:${fresh!.aliasId}`);
          });
          return { preempted: preempted!, fresh: fresh! };
        });

        expect(committed.preempted._id).toBe(expiredDoc!._id);
        expect(committed.preempted.filename).toBeUndefined();
        expect(committed.preempted.disabledAt).toBeUndefined();
        expect(events).toEqual([
          `preempted:${expiredDoc!._id}:tx-new-alias`,
          'fresh:tx-fresh-alias'
        ]);
        expect(await repo.findByAliasId({ aliasId: 'tx-fresh-alias' })).not.toBeNull();

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.createMany({
              items: [
                {
                  aliasId: 'tx-abort-alias',
                  aliasKey: makeAliasKey('txabort'),
                  bucketName: 'fastgpt-private',
                  objectKey: 'tx/abort.txt',
                  lastIssuedAt: serverNow,
                  purgeAt: activePurgeAt
                }
              ],
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByAliasId({ aliasId: 'tx-abort-alias' })).toBeNull();

        await expect(
          runInTransaction(async (tx) => {
            await repo.createMany({
              items: [
                {
                  aliasId: 'tx-pre-conflict-alias',
                  aliasKey: makeAliasKey('txpreconflict'),
                  bucketName: 'fastgpt-private',
                  objectKey: 'tx/pre.txt',
                  lastIssuedAt: serverNow,
                  purgeAt: activePurgeAt
                }
              ],
              tx
            });
            await repo.createMany({
              items: [
                {
                  aliasId: 'tx-conflict-alias',
                  aliasKey: makeAliasKey('txfresh'),
                  bucketName: 'fastgpt-private',
                  objectKey: 'tx/conflict.txt',
                  lastIssuedAt: serverNow,
                  purgeAt: activePurgeAt
                }
              ],
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(await repo.findByAliasId({ aliasId: 'tx-pre-conflict-alias' })).toBeNull();
      });

      it('deletes expired aliases in bounded batches via deleteExpiredBefore while preserving active leases', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const cutoff = new Date(serverNow.getTime() + 10_000);

        await repo.createMany({
          items: [
            {
              aliasId: 'exp-cleanup-1',
              aliasKey: makeAliasKey('expclean1'),
              bucketName: 'fastgpt-private',
              objectKey: 'cleanup/1.txt',
              lastIssuedAt: serverNow,
              purgeAt: new Date(cutoff.getTime() - 2_000)
            },
            {
              aliasId: 'exp-cleanup-2',
              aliasKey: makeAliasKey('expclean2'),
              bucketName: 'fastgpt-private',
              objectKey: 'cleanup/2.txt',
              lastIssuedAt: serverNow,
              purgeAt: cutoff
            },
            {
              aliasId: 'active-cleanup-keep',
              aliasKey: makeAliasKey('actclean1'),
              bucketName: 'fastgpt-private',
              objectKey: 'cleanup/keep.txt',
              lastIssuedAt: serverNow,
              purgeAt: new Date(cutoff.getTime() + 60 * 60 * 1000)
            }
          ]
        });

        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1 })).toBe(1);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 10 })).toBe(1);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 10 })).toBe(0);
        expect(await repo.findByAliasId({ aliasId: 'active-cleanup-keep' })).not.toBeNull();
      });

      it('validates session dialect and datasource on the very first line before empty short-circuits', async () => {
        const wrongDialectTx = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: {}
        }).session;
        const wrongDatasourceTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: {}
        }).session;

        for (const badTx of [wrongDialectTx, wrongDatasourceTx]) {
          await expect(repo.createMany({ items: [], tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.findByAliasKeysWithServerTime({ aliasKeys: [], tx: badTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.touchLeases({ items: [], tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.deleteByObjects({ bucketName: 'fastgpt-private', objectKeys: [], tx: badTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.deleteExpiredBefore({ limit: 0, tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
        }
      });

      it('forwards non-transactional ClientSession (inTransaction === false) through unordered createMany and expired preemption', async () => {
        if (getDbRuntime().dialect !== 'mongo') {
          return;
        }

        const serverNow = await getCurrentMongoServerTime(s3DownloadAliasMongoCollection);
        const expiredPurgeAt = new Date(serverNow.getTime() - 1_500);
        const activePurgeAt = new Date(serverNow.getTime() + 60 * 60 * 1000);

        const [expiredSeed] = await repo.createMany({
          items: [
            {
              aliasId: 'nontx-session-old-alias',
              aliasKey: makeAliasKey('nontxsession_exp'),
              bucketName: 'fastgpt-private',
              objectKey: 'nontx/old.txt',
              filename: 'stale.txt',
              disabledAt: serverNow,
              lastIssuedAt: serverNow,
              purgeAt: expiredPurgeAt
            }
          ]
        });

        const boundModel = getDbRuntime().bindMongoModel<
          S3DownloadAliasMongoDoc,
          Model<S3DownloadAliasMongoDoc>
        >(s3DownloadAliasMongoCollection);
        const rawSession = await boundModel.db.startSession();
        const insertManySpy = vi.spyOn(boundModel, 'insertMany');
        const findOneAndUpdateSpy = vi.spyOn(boundModel, 'findOneAndUpdate');

        try {
          expect(rawSession.inTransaction()).toBe(false);
          const managed = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });

          const created = await repo.createMany({
            items: [
              {
                aliasId: 'nontx-session-fresh-alias',
                aliasKey: makeAliasKey('nontxsession_fresh'),
                bucketName: 'fastgpt-private',
                objectKey: 'nontx/fresh.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              },
              {
                aliasId: 'nontx-session-new-alias',
                aliasKey: expiredSeed!.aliasKey,
                bucketName: 'fastgpt-private',
                objectKey: 'nontx/new.txt',
                lastIssuedAt: serverNow,
                purgeAt: activePurgeAt
              }
            ],
            tx: managed.session
          });

          expect(created).toHaveLength(2);
          expect(created[0]?.aliasId).toBe('nontx-session-fresh-alias');
          expect(created[1]?._id).toBe(expiredSeed!._id);
          expect(created[1]?.aliasId).toBe('nontx-session-new-alias');
          expect(created[1]?.filename).toBeUndefined();
          expect(created[1]?.disabledAt).toBeUndefined();

          expect(insertManySpy).toHaveBeenCalledTimes(1);
          const firstInsertCallArgs: readonly unknown[] = insertManySpy.mock.calls[0] ?? [];
          expect(firstInsertCallArgs[1]).toMatchObject({
            session: rawSession,
            ordered: false
          });
          expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          expect(findOneAndUpdateSpy.mock.calls[0]?.[2]).toMatchObject({
            session: rawSession
          });
        } finally {
          insertManySpy.mockRestore();
          findOneAndUpdateSpy.mockRestore();
          await rawSession.endSession();
        }
      });

      it('uses declared OceanBase indexes across primary query paths including clock CTE LEFT JOIN', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor<S3DownloadAliasDatabase>({ datasource: 'main' });
        const serverNow = await getCurrentServerNow('oceanbase');
        const basePurgeMs = serverNow.getTime() + 60 * 60 * 1000;
        await obDb
          .insertInto(S3DownloadAliasTableName)
          .values(
            Array.from({ length: 80 }, (_, index) => ({
              _id: createEntityId(),
              alias_id: `explain-alias-${index}`,
              alias_key: makeAliasKey(`explain-key-${index}-`),
              bucket_name: index % 2 === 0 ? 'fastgpt-private' : 'fastgpt-public',
              object_key: `explain/obj-${index}`,
              filename: null,
              response_content_type: null,
              create_time: serverNow,
              update_time: serverNow,
              last_issued_at: serverNow,
              purge_at: new Date(basePurgeMs + index * 1000),
              disabled_at: null
            }))
          )
          .execute();
        await sql`ANALYZE TABLE ${sql.table(S3DownloadAliasTableName)}`.execute(obDb);

        const aliasIdPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () => repo.findByAliasId({ aliasId: 'explain-alias-0' })
        });
        expect(aliasIdPlans).toHaveLength(1);
        expect(aliasIdPlans[0]?.plan).toContain('fg_s3_da_alias_id');
        expect(aliasIdPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

        const ctePlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () =>
            repo.findByAliasKeysWithServerTime({
              aliasKeys: [makeAliasKey('explain-key-0-'), makeAliasKey('explain-key-1-')]
            })
        });
        expect(ctePlans).toHaveLength(1);
        expect(ctePlans[0]?.plan).toContain('fg_s3_da_alias_key');
        expect(ctePlans[0]?.plan).not.toMatch(/TABLE FULL SCAN\s*\|\s*s3_download_aliases/);

        const deleteObjPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () =>
            repo.deleteByObjects({
              bucketName: 'fastgpt-private',
              objectKeys: ['explain/obj-0']
            })
        });
        expect(deleteObjPlans).toHaveLength(1);
        expect(deleteObjPlans[0]?.plan).toContain('fg_s3_da_bucket_obj');
        expect(deleteObjPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

        const deleteExpiredPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () =>
            repo.deleteExpiredBefore({
              before: new Date(basePurgeMs - 1000),
              limit: 10
            })
        });
        expect(deleteExpiredPlans).toHaveLength(1);
        expect(deleteExpiredPlans[0]?.plan).toContain('fg_s3_da_purge_at');
        expect(deleteExpiredPlans[0]?.plan).not.toContain('TABLE FULL SCAN');
      });
    });
  }
});

describe('S3DownloadAliasRepository MongoDB indexes & query plans', () => {
  it('preserves all 4 legacy indexes and uses IXSCAN without SORT across all production queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [s3DownloadAliasMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [s3DownloadAliasMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(S3DownloadAliasCollectionName);
      const liveIndexes = await collection.indexes();
      const aliasIdIdx = liveIndexes.find((idx) => idx.name === 'aliasId_1');
      const aliasKeyIdx = liveIndexes.find((idx) => idx.name === 'aliasKey_1');
      const purgeAtIdx = liveIndexes.find((idx) => idx.name === 'purgeAt_1');
      const objectIdx = liveIndexes.find((idx) => idx.name === 'bucketName_1_objectKey_1');

      expect(aliasIdIdx?.key).toEqual({ aliasId: 1 });
      expect(aliasIdIdx?.unique).toBe(true);
      expect(aliasKeyIdx?.key).toEqual({ aliasKey: 1 });
      expect(aliasKeyIdx?.unique).toBe(true);
      expect(purgeAtIdx?.key).toEqual({ purgeAt: 1 });
      expect(purgeAtIdx?.expireAfterSeconds).toBe(0);
      expect(objectIdx?.key).toEqual({ bucketName: 1, objectKey: 1 });

      const now = new Date();
      const cutoff = new Date(now.getTime() + 30 * 60 * 1000);
      const basePurgeMs = cutoff.getTime() - 20 * 60 * 1000;

      await collection.insertMany([
        ...Array.from({ length: 40 }, (_, index) => ({
          _id: new Types.ObjectId(),
          aliasId: `plan-alias-${index}`,
          aliasKey: makeAliasKey(`plankey-${index}-`),
          bucketName: 'fastgpt-private',
          objectKey: `plan/obj-${index}`,
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(basePurgeMs + index)
        })),
        ...Array.from({ length: 20 }, (_, index) => ({
          _id: new Types.ObjectId(),
          aliasId: `plan-alias-active-${index}`,
          aliasKey: makeAliasKey(`plankey-active-${index}-`),
          bucketName: 'fastgpt-private',
          objectKey: `plan/obj-active-${index}`,
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(cutoff.getTime() + (index + 1) * 60 * 1000)
        })),
        {
          _id: new Types.ObjectId(),
          aliasId: 'plan-alias-fresh',
          aliasKey: makeAliasKey('plankey-fresh-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/obj-fresh',
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(cutoff.getTime() + 30 * 60 * 1000)
        }
      ]);

      // 1. findByAliasId 真实查询形态（{ aliasId }）：命中 aliasId_1，无 SORT / COLLSCAN
      const aliasIdExplain = MongoExplainStatsSchema.parse(
        await collection
          .find(
            { aliasId: 'plan-alias-fresh' },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .limit(1)
          .explain('executionStats')
      );
      const aliasIdStages = collectMongoWinningPlanStages(aliasIdExplain);
      expect(aliasIdStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aliasIdStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aliasIdStages.some((stage) => isMongoIndexScanStage(stage, 'aliasId_1'))).toBe(true);
      expect(aliasIdExplain.executionStats.nReturned).toBe(1);

      // 2. findByAliasKeysWithServerTime 实际 aggregate $facet 管道命中 aliasKey_1，无 SORT / COLLSCAN
      const rawAggregateExplain = await collection
        .aggregate(
          [
            {
              $match: {
                aliasKey: {
                  $in: [makeAliasKey('plankey-fresh-'), makeAliasKey('plankey-0-')]
                },
                $expr: {
                  $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $gt: ['$purgeAt', '$$NOW'] }]
                }
              }
            },
            {
              $facet: {
                docs: [{ $project: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }]
              }
            },
            {
              $project: {
                docs: 1,
                serverTime: '$$NOW'
              }
            }
          ],
          { explain: true }
        )
        .toArray();
      const aggregateExplainRoot = isRecord(rawAggregateExplain[0])
        ? rawAggregateExplain[0]
        : rawAggregateExplain;
      const cursorStage =
        isRecord(aggregateExplainRoot) && Array.isArray(aggregateExplainRoot.stages)
          ? aggregateExplainRoot.stages.find((stage) => isRecord(stage) && '$cursor' in stage)
          : undefined;
      const aggregateCursorExplain = MongoExplainStatsSchema.parse(
        isRecord(cursorStage) && '$cursor' in cursorStage
          ? cursorStage.$cursor
          : aggregateExplainRoot
      );
      const aggregateStages = collectMongoWinningPlanStages(aggregateCursorExplain);
      expect(aggregateStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(aggregateStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(aggregateStages.some((stage) => isMongoIndexScanStage(stage, 'aliasKey_1'))).toBe(
        true
      );

      // 3. deleteByObjects 真实查询形态（bucketName + objectKey $in）命中 bucketName_1_objectKey_1，无 SORT / COLLSCAN
      const objectDeleteExplain = MongoExplainStatsSchema.parse(
        await collection
          .find(
            {
              bucketName: 'fastgpt-private',
              objectKey: { $in: ['plan/obj-fresh'] }
            },
            { projection: { _id: 1 } }
          )
          .explain('executionStats')
      );
      const objectDeleteStages = collectMongoWinningPlanStages(objectDeleteExplain);
      expect(objectDeleteStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(objectDeleteStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        objectDeleteStages.some((stage) => isMongoIndexScanStage(stage, 'bucketName_1_objectKey_1'))
      ).toBe(true);
      expect(objectDeleteExplain.executionStats.nReturned).toBe(1);

      // 4. preemptExpiredRow 真实查询形态（aliasKey + $expr 服务端时钟 $$NOW）走索引，无 SORT / COLLSCAN
      const preemptExplain = MongoExplainStatsSchema.parse(
        await collection
          .find(
            {
              aliasKey: makeAliasKey('plankey-fresh-'),
              $expr: {
                $and: [{ $eq: [{ $type: '$purgeAt' }, 'date'] }, { $lte: ['$purgeAt', '$$NOW'] }]
              }
            },
            { projection: S3_DOWNLOAD_ALIAS_EXPLAIN_PROJECTION }
          )
          .explain('executionStats')
      );
      const preemptStages = collectMongoWinningPlanStages(preemptExplain);
      expect(preemptStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(preemptStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        preemptStages.some(
          (stage) =>
            isMongoIndexScanStage(stage, 'aliasKey_1') || isMongoIndexScanStage(stage, 'purgeAt_1')
        )
      ).toBe(true);
      expect(preemptExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.nReturned).toBe(0);

      // 5. deleteExpiredBefore 沿 purgeAt_1 索引有界分批清理过期别名且保留活跃记录
      const repo = injectRepo(S3DownloadAliasRepoToken);
      const cleanupCutoff = new Date(now.getTime() + 5_000);
      await collection.insertMany([
        {
          _id: new Types.ObjectId(),
          aliasId: 'cleanup-exp-1',
          aliasKey: makeAliasKey('cleanup-exp-1-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/cleanup-1',
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: new Date(cleanupCutoff.getTime() - 1_000)
        },
        {
          _id: new Types.ObjectId(),
          aliasId: 'cleanup-exp-2',
          aliasKey: makeAliasKey('cleanup-exp-2-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/cleanup-2',
          createTime: now,
          updateTime: now,
          lastIssuedAt: now,
          purgeAt: cleanupCutoff
        }
      ]);
      expect(await repo.deleteExpiredBefore({ before: cleanupCutoff, limit: 1 })).toBe(1);
      expect(await repo.deleteExpiredBefore({ before: cleanupCutoff })).toBe(1);
      expect(await repo.deleteExpiredBefore({ before: cleanupCutoff })).toBe(0);
    } finally {
      await harness.close();
    }
  });
});
