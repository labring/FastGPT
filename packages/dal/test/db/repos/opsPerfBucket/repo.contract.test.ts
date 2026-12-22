import { sql } from 'kysely';
import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OpsPerfDomainValues,
  OpsPerfGranularityValues
} from '@fastgpt/global/common/opsPerf/constants';
import { DatasetSearchBucketStagesSchema } from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  getMongoServerTime,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { OpsPerfBucketRepoToken } from '@fastgpt/dal/db/repos/opsPerfBucket/repo';
import {
  MergeOpsPerfBucketItemWriteSchema,
  type MergeOpsPerfBucketItemWriteInput,
  OpsPerfBucketDomainReadSchema
} from '@fastgpt/dal/db/repos/opsPerfBucket/repo.type';
import {
  OpsPerfBucketCollectionName,
  opsPerfBucketMongoCollection,
  type OpsPerfBucketMongoDoc
} from '../../../../db/repos/opsPerfBucket/mongo/schema';
import {
  OPS_PERF_BUCKET_OCEANBASE_DDL,
  OpsPerfBucketTableName,
  OpsPerfBucketUniqueKeyName,
  type OpsPerfBucketsDatabase
} from '../../../../db/repos/opsPerfBucket/oceanbase/table';
import { getDbServerNow as getSharedDbServerNow, parseJsonIfStr } from '../contractHelpers';

const createFutureExpireAt = (baseTime: Date = new Date(), days = 90): Date =>
  new Date(baseTime.getTime() + days * 24 * 3600_000);

const alignToUtcHour = (date: Date): Date => {
  const aligned = new Date(date.getTime());
  aligned.setUTCMinutes(0, 0, 0);
  return aligned;
};

const buildLegacyBucketSchema = () =>
  new Schema({
    schemaVersion: { type: Number, default: 1 },
    domain: { type: String, required: true, enum: OpsPerfDomainValues },
    granularity: { type: String, required: true, enum: OpsPerfGranularityValues, default: '1h' },
    bucketTime: { type: Date, required: true },
    expireAt: { type: Date, required: true },
    dimKey: { type: String, required: true },
    dims: { type: Object, default: {} },
    total: {
      count: { type: Number, default: 0 },
      errorCount: { type: Number, default: 0 },
      sumMs: { type: Number, default: 0 },
      maxMs: { type: Number, default: 0 },
      hist: { type: Object, default: {} }
    },
    stages: { type: Object, default: {} },
    metrics: { type: Object, default: {} }
  });

describe('OpsPerfBucketRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, log datasource, schema options, and 3 legacy indexes', () => {
    expect(OpsPerfBucketCollectionName).toBe('ops_perf_buckets');
    expect(opsPerfBucketMongoCollection.datasource).toBe('log');
    expect(opsPerfBucketMongoCollection.schema.get('minimize')).toBe(true);
    expect(opsPerfBucketMongoCollection.schema.get('timestamps')).toBe(false);
    expect(opsPerfBucketMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      opsPerfBucketMongoCollection.indexes.map(({ key, options }) => ({
        key,
        unique: options?.unique,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { domain: 1, granularity: 1, bucketTime: 1, dimKey: 1 },
        unique: true,
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, granularity: 1, bucketTime: -1 },
        unique: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { expireAt: 1 },
        unique: undefined,
        expireAfterSeconds: 0
      }
    ]);
  });

  it('routes to OceanBase under oceanbase dialect and rejects foreign mongo DbSessions', async () => {
    const { db, queries } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpsPerfBucketRepoToken);
    const now = new Date();
    const res = await repo.findByDomainSince({
      domain: 'dataset.embedding',
      granularity: '1h',
      startTime: now
    });
    expect(res).toEqual([]);
    expect(queries.some((query) => query.sql.includes('`ops_perf_buckets`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(
      repo.mergeBucketIncrements({ items: [], tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);
    await expect(
      repo.findByDomainSince({
        domain: 'dataset.embedding',
        startTime: now,
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [opsPerfBucketMongoCollection],
      oceanBaseTables: [OpsPerfBucketTableName],
      oceanBaseDdls: [OPS_PERF_BUCKET_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('classifies OceanBase 6225 unknown outcome in implicit write tx instead of bypassing runInTransaction', async () => {
    const unknownOutcomeErr = Object.assign(new Error('Transaction outcome unknown'), {
      errno: 6225,
      sqlState: 'HY000'
    });
    const { db } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async () => {
        throw unknownOutcomeErr;
      }
    });

    const repo = injectRepo(OpsPerfBucketRepoToken);
    const now = new Date('2026-11-01T00:00:00.000Z');
    await expect(
      repo.mergeBucketIncrements({
        items: [
          {
            domain: 'dataset.embedding',
            granularity: '1h',
            bucketTime: now,
            expireAt: new Date(now.getTime() + 3600_000),
            dimKey: 'model=err-6225',
            dims: { model: 'err-6225' },
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 }
          }
        ]
      })
    ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
  });

  it('deletes an expired colliding bucket and retries insert after 1062 when lock-read misses', async () => {
    let lockReads = 0;
    let expiredDeletes = 0;
    let inserts = 0;

    const { db } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.startsWith('select ') && compiled.sql.includes('for update')) {
        lockReads += 1;
        return { rows: [] };
      }
      if (compiled.sql.startsWith('delete from `ops_perf_buckets`')) {
        expiredDeletes += 1;
        return { rows: [], numAffectedRows: BigInt(expiredDeletes === 2 ? 1 : 0) };
      }
      if (compiled.sql.startsWith('insert into `ops_perf_buckets`')) {
        inserts += 1;
        if (inserts === 1) {
          throw Object.assign(
            new Error(
              `Duplicate entry 'x' for key 'ops_perf_buckets.${OpsPerfBucketUniqueKeyName}'`
            ),
            {
              errno: 1062,
              code: 'ER_DUP_ENTRY'
            }
          );
        }
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpsPerfBucketRepoToken);
    const now = new Date('2026-11-01T00:00:00.000Z');
    const txSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: { engine: 'ob-mock' }
    }).session;

    await repo.mergeBucketIncrements({
      items: [
        {
          domain: 'dataset.embedding',
          granularity: '1h',
          bucketTime: now,
          expireAt: new Date(now.getTime() + 3600_000),
          dimKey: 'model=expire-between-conflict-and-lock',
          dims: { model: 'expire-between-conflict-and-lock' },
          total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 }
        }
      ],
      tx: txSession
    });

    expect(lockReads).toBe(2);
    expect(expiredDeletes).toBe(2);
    expect(inserts).toBe(2);
  });

  it('commits mergeBucketIncrements in bounded chunks when tx is omitted and stays single-tx when tx is supplied', async () => {
    const txChunkSizes: number[] = [];
    const committedKeys = new Set<string>();
    let txCount = 0;

    const createTxDb = (pending: Set<string>, failOnInsert: boolean) =>
      createMockOceanBaseKysely(async (compiled) => {
        if (compiled.sql.startsWith('select ') && compiled.sql.includes('for update')) {
          return { rows: [] };
        }
        if (compiled.sql.startsWith('delete from `ops_perf_buckets`')) {
          return { rows: [], numAffectedRows: BigInt(0) };
        }
        if (compiled.sql.startsWith('insert into `ops_perf_buckets`')) {
          if (failOnInsert) {
            throw new Error('simulated chunk 2 failure');
          }
          const dimKeyParam = compiled.parameters[6];
          pending.add(
            Buffer.isBuffer(dimKeyParam) ? dimKeyParam.toString('utf8') : String(dimKeyParam)
          );
          return { rows: [], numAffectedRows: BigInt(1) };
        }
        return { rows: [] };
      }).db;

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as ReturnType<typeof createTxDb> | undefined) ?? createTxDb(new Set(), false),
      transactionRunner: async ({ execute }) => {
        txCount += 1;
        const pending = new Set<string>();
        const result = await execute(createTxDb(pending, false));
        txChunkSizes.push(pending.size);
        for (const key of pending) {
          committedKeys.add(key);
        }
        return result;
      }
    });

    const repo = injectRepo(OpsPerfBucketRepoToken);
    const now = new Date('2026-11-01T00:00:00.000Z');
    const makeItems = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, idx) => ({
        domain: 'dataset.embedding' as const,
        granularity: '1h' as const,
        bucketTime: now,
        expireAt: new Date(now.getTime() + 3600_000),
        dimKey: `${prefix}-${String(idx).padStart(3, '0')}`,
        dims: { model: 'bge-m3' },
        total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 }
      }));

    await repo.mergeBucketIncrements({ items: makeItems(120, 'non-tx') });
    expect(txCount).toBe(3);
    expect(txChunkSizes).toEqual([50, 50, 20]);
    expect(committedKeys.size).toBe(120);

    // 外部显式传 tx 时保持单事务原子性（不按 50 分片）。
    const externalPending = new Set<string>();
    const externalTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: createTxDb(externalPending, false)
    }).session;
    txCount = 0;
    await repo.mergeBucketIncrements({ items: makeItems(120, 'with-tx'), tx: externalTx });
    expect(txCount).toBe(0);
    expect(externalPending.size).toBe(120);

    // 非事务分片中途失败时，已提交的前序分片保留而不整窗丢弃。
    await closeDbRuntime();
    committedKeys.clear();
    txChunkSizes.length = 0;
    let partialTxCount = 0;
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as ReturnType<typeof createTxDb> | undefined) ?? createTxDb(new Set(), false),
      transactionRunner: async ({ execute }) => {
        partialTxCount += 1;
        const pending = new Set<string>();
        const result = await execute(createTxDb(pending, partialTxCount === 2));
        txChunkSizes.push(pending.size);
        for (const key of pending) {
          committedKeys.add(key);
        }
        return result;
      }
    });
    await expect(
      injectRepo(OpsPerfBucketRepoToken).mergeBucketIncrements({
        items: makeItems(120, 'partial')
      })
    ).rejects.toThrow('simulated chunk 2 failure');
    expect(partialTxCount).toBe(2);
    expect(txChunkSizes).toEqual([50]);
    expect(committedKeys.size).toBe(50);
  });
});

describe('OpsPerfBucketRepository live contract (MongoDB + OceanBase shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [opsPerfBucketMongoCollection],
    oceanBaseTables: [OpsPerfBucketTableName],
    oceanBaseDdls: [OPS_PERF_BUCKET_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OpsPerfBucketRepoToken);

      const getObLogDb = () =>
        getOceanBaseExecutor<OpsPerfBucketsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const getDbServerNow = () =>
        getSharedDbServerNow({
          dialect: backend.dialect,
          mongoCollection: opsPerfBucketMongoCollection,
          getObDb: getObLogDb
        });

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('merges atomic bucket increments across domains, validates safe path keys, and filters queries cleanly', async () => {
        const dbNow = await getDbServerNow();
        const hour1 = new Date(alignToUtcHour(dbNow).getTime() - 2 * 3600_000);
        const hour2 = new Date(hour1.getTime() + 3600_000);

        const searchDims = {
          searchMode: 'mixedRecall',
          indexScale: 'm_100k',
          usingReRank: true,
          usingExtension: false,
          searchEngine: 'pg'
        } as const;
        const dimKey =
          'indexScale=m_100k|searchEngine=pg|searchMode=mixedRecall|usingExtension=false|usingReRank=true';

        // 1. 首次写入 + 二次增量合并：验证 $setOnInsert、$inc 累加与 $max 双向保持最大耗时
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour1,
              expireAt: createFutureExpireAt(hour1),
              dimKey,
              dims: searchDims,
              total: { count: 2, errorCount: 1, sumMs: 500, maxMs: 350, hist: { '7': 1, '6': 1 } },
              stages: {
                vectorRecall: {
                  count: 2,
                  errorCount: 0,
                  sumMs: 220,
                  maxMs: 140,
                  hist: { '4': 2 }
                }
              },
              metrics: { pgHnswCount: 2 }
            },
            {
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: hour2,
              expireAt: createFutureExpireAt(hour2),
              dimKey: 'model=text-embedding-3-small',
              dims: { model: 'text-embedding-3-small' },
              total: { count: 3, errorCount: 0, sumMs: 180, maxMs: 90, hist: { '3': 3 } },
              stages: {},
              metrics: {}
            }
          ]
        });

        let rawInitialId!: string;
        let rawInitialExpireAt!: Date;
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfBucketMongoDoc,
            Model<OpsPerfBucketMongoDoc>
          >(opsPerfBucketMongoCollection);
          const rawInitial = await model.collection.findOne({
            domain: 'dataset.search',
            granularity: '1h',
            bucketTime: hour1,
            dimKey
          });
          expect(rawInitial).not.toBeNull();
          expect(Object.hasOwn(rawInitial!, '__v')).toBe(false);
          rawInitialId = String(rawInitial?._id);
          rawInitialExpireAt = rawInitial!.expireAt;

          const rawEmb = await model.collection.findOne({
            domain: 'dataset.embedding',
            bucketTime: hour2
          });
          expect(rawEmb?.total?.hist).toEqual({ '3': 3 });
          expect(rawEmb?.stages).toEqual({});
          expect(rawEmb?.metrics).toEqual({});
        } else {
          const rawInitial = await getObLogDb()
            .selectFrom(OpsPerfBucketTableName)
            .selectAll()
            .where('domain', '=', 'dataset.search')
            .where('granularity', '=', '1h')
            .where('bucket_time', '=', hour1)
            .where('dim_key', '=', Buffer.from(dimKey, 'utf8'))
            .executeTakeFirst();
          expect(rawInitial).toBeDefined();
          rawInitialId = rawInitial!._id;
          rawInitialExpireAt = rawInitial!.expire_at;

          const rawEmb = await getObLogDb()
            .selectFrom(OpsPerfBucketTableName)
            .selectAll()
            .where('domain', '=', 'dataset.embedding')
            .where('bucket_time', '=', hour2)
            .executeTakeFirst();
          expect(parseJsonIfStr(rawEmb?.stages)).toEqual({});
          expect(parseJsonIfStr(rawEmb?.metrics)).toEqual({});
        }

        // 第二批合入：total.maxMs 更大 (600 > 350)，vectorRecall.maxMs 更小 (80 < 140)
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour1,
              expireAt: createFutureExpireAt(hour1, 1),
              dimKey,
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 600, maxMs: 600, hist: { '8': 1 } },
              stages: {
                vectorRecall: {
                  count: 1,
                  errorCount: 1,
                  sumMs: 80,
                  maxMs: 80,
                  hist: { '3': 1 }
                }
              },
              metrics: { pgHnswCount: 1, droppedEventCount: 2 }
            },
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour2,
              expireAt: createFutureExpireAt(hour2),
              dimKey: 'searchMode=embedding|indexScale=s_10k',
              dims: {
                searchMode: 'embedding',
                indexScale: 's_10k',
                usingReRank: false,
                usingExtension: false,
                searchEngine: 'pg'
              },
              total: { count: 1, errorCount: 0, sumMs: 100, maxMs: 100, hist: { '3': 1 } },
              stages: {},
              metrics: {}
            }
          ]
        });

        const mergedBuckets = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour1,
          searchMode: 'mixedRecall',
          indexScale: 'm_100k',
          useReadReplica: true
        });
        expect(mergedBuckets).toHaveLength(1);
        // NO-PAD 精确字节比较：尾随空格不应命中 'mixedRecall' / 'm_100k'。
        expect(
          await repo.findByDomainSince({
            domain: 'dataset.search',
            granularity: '1h',
            startTime: hour1,
            searchMode: 'mixedRecall ' as Parameters<
              typeof repo.findByDomainSince<'dataset.search'>
            >[0]['searchMode'],
            indexScale: 'm_100k'
          })
        ).toHaveLength(0);
        expect(
          await repo.findByDomainSince({
            domain: 'dataset.search',
            granularity: '1h',
            startTime: hour1,
            searchMode: 'mixedRecall',
            indexScale: 'm_100k ' as Parameters<
              typeof repo.findByDomainSince<'dataset.search'>
            >[0]['indexScale']
          })
        ).toHaveLength(0);
        const merged = mergedBuckets[0]!;
        expect(merged._id).toBe(rawInitialId);
        expect(merged.schemaVersion).toBe(1);
        // 首次写入中的 expireAt 不应被第二次合入覆写
        expect(merged.expireAt).toEqual(rawInitialExpireAt);
        expect(merged.total).toEqual({
          count: 3,
          errorCount: 1,
          sumMs: 1100,
          maxMs: 600,
          hist: { '6': 1, '7': 1, '8': 1 }
        });
        expect(merged.stages.vectorRecall).toEqual({
          count: 3,
          errorCount: 1,
          sumMs: 300,
          maxMs: 140,
          hist: { '3': 1, '4': 2 }
        });
        expect(merged.metrics).toEqual({
          pgHnswCount: 3,
          droppedEventCount: 2
        });

        const sinceHour2 = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour2
        });
        expect(sinceHour2).toHaveLength(1);
        expect(sinceHour2[0]?.dims.searchMode).toBe('embedding');

        // 1b. 阶段直方图缺省或零增量时不合成 stages.<key>.hist 键，保持 Object.hasOwn(stage, 'hist') === false，且已有 hist 不被覆盖
        const hour3 = new Date(hour2.getTime() + 3600_000);
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: createFutureExpireAt(hour3),
              dimKey: 'stage-hist-omitted',
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 25, maxMs: 25 },
              stages: {
                vectorRecall: { count: 1, errorCount: 0, sumMs: 25, maxMs: 25, hist: { '1': 0 } },
                fullTextRecall: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 }
              },
              metrics: {}
            }
          ]
        });
        const omittedHistRows = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        expect(omittedHistRows).toHaveLength(1);
        expect(Object.hasOwn(omittedHistRows[0]!.stages.vectorRecall!, 'hist')).toBe(false);
        expect(Object.hasOwn(omittedHistRows[0]!.stages.fullTextRecall!, 'hist')).toBe(false);
        expect(omittedHistRows[0]!.total.hist).toEqual({});

        // 合入另一阶段后，未改动的 existing 阶段也不补 hist，且含非零增量阶段正常建立 hist
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: createFutureExpireAt(hour3),
              dimKey: 'stage-hist-omitted',
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 30, maxMs: 30 },
              stages: {
                fullTextRecall: { count: 1, errorCount: 0, sumMs: 30, maxMs: 30, hist: { '2': 1 } }
              },
              metrics: {}
            }
          ]
        });
        const updatedHistRows = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        expect(Object.hasOwn(updatedHistRows[0]!.stages.vectorRecall!, 'hist')).toBe(false);
        expect(updatedHistRows[0]!.stages.fullTextRecall!.hist).toEqual({ '2': 1 });

        // 同阶段连续多批：先正增量建立 hist，再依次省略 / 传 {} / 全零，均保留既有 hist 且不抛错，随后再累加正增量
        const multiBatchDimKey = 'stage-hist-multi-batch';
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: createFutureExpireAt(hour3),
              dimKey: multiBatchDimKey,
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '2': 1 } },
              stages: {
                vectorRecall: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '2': 1 } },
                fullTextRecall: { count: 1, errorCount: 0, sumMs: 5, maxMs: 5 }
              },
              metrics: {}
            }
          ]
        });
        const emptyStageHistBatches: Array<
          Extract<MergeOpsPerfBucketItemWriteInput, { domain: 'dataset.search' }>['stages']
        > = [
          {
            vectorRecall: { count: 1, errorCount: 0, sumMs: 12, maxMs: 12 },
            fullTextRecall: { count: 1, errorCount: 0, sumMs: 6, maxMs: 6 }
          },
          {
            vectorRecall: { count: 1, errorCount: 0, sumMs: 14, maxMs: 14, hist: {} },
            fullTextRecall: { count: 1, errorCount: 0, sumMs: 7, maxMs: 7, hist: {} }
          },
          {
            vectorRecall: { count: 1, errorCount: 0, sumMs: 16, maxMs: 16, hist: { '1': 0 } },
            fullTextRecall: { count: 1, errorCount: 0, sumMs: 8, maxMs: 8, hist: { '1': 0 } }
          }
        ];
        for (const nextStages of emptyStageHistBatches) {
          await repo.mergeBucketIncrements({
            items: [
              {
                domain: 'dataset.search',
                granularity: '1h',
                bucketTime: hour3,
                expireAt: createFutureExpireAt(hour3),
                dimKey: multiBatchDimKey,
                dims: searchDims,
                total: { count: 1, errorCount: 0, sumMs: 15, maxMs: 15 },
                stages: nextStages,
                metrics: {}
              }
            ]
          });
        }
        const midMultiRows = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        const midMulti = midMultiRows.find((b) => b.dimKey === multiBatchDimKey);
        expect(midMulti?.stages.vectorRecall).toEqual({
          count: 4,
          errorCount: 0,
          sumMs: 52,
          maxMs: 16,
          hist: { '2': 1 }
        });
        expect(midMulti?.stages.fullTextRecall).toEqual({
          count: 4,
          errorCount: 0,
          sumMs: 26,
          maxMs: 8
        });
        expect(Object.hasOwn(midMulti!.stages.fullTextRecall!, 'hist')).toBe(false);

        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: createFutureExpireAt(hour3),
              dimKey: multiBatchDimKey,
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 20, maxMs: 20, hist: { '3': 1 } },
              stages: {
                vectorRecall: { count: 1, errorCount: 0, sumMs: 20, maxMs: 20, hist: { '3': 1 } },
                fullTextRecall: { count: 1, errorCount: 0, sumMs: 9, maxMs: 9, hist: { '4': 2 } }
              },
              metrics: {}
            }
          ]
        });
        const finalMultiRows = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        const finalMulti = finalMultiRows.find((b) => b.dimKey === multiBatchDimKey);
        expect(finalMulti?.stages.vectorRecall).toEqual({
          count: 5,
          errorCount: 0,
          sumMs: 72,
          maxMs: 20,
          hist: { '2': 1, '3': 1 }
        });
        expect(finalMulti?.stages.fullTextRecall).toEqual({
          count: 5,
          errorCount: 0,
          sumMs: 35,
          maxMs: 9,
          hist: { '4': 2 }
        });

        const seedRawExpiredBucket = async ({
          id,
          dimKey,
          expireAt,
          count = 9
        }: {
          id: string;
          dimKey: string;
          expireAt: Date;
          count?: number;
        }) => {
          await ctx.insertRawRow({
            table: OpsPerfBucketCollectionName,
            row:
              backend.dialect === 'mongo'
                ? {
                    _id: new Types.ObjectId(id),
                    schemaVersion: 1,
                    domain: 'dataset.search',
                    granularity: '1h',
                    bucketTime: hour3,
                    expireAt,
                    dimKey,
                    dims: searchDims,
                    total: { count, errorCount: 0, sumMs: count * 10, maxMs: 20, hist: {} },
                    stages: {},
                    metrics: {}
                  }
                : {
                    _id: id,
                    schema_version: 1,
                    domain: 'dataset.search',
                    granularity: '1h',
                    bucket_time: hour3,
                    expire_at: expireAt,
                    dim_key: Buffer.from(dimKey, 'utf8'),
                    dim_search_mode: 'mixedRecall',
                    dim_index_scale: 'm_100k',
                    dims: JSON.stringify(searchDims),
                    total: JSON.stringify({
                      count,
                      errorCount: 0,
                      sumMs: count * 10,
                      maxMs: 20,
                      hist: {}
                    }),
                    stages: JSON.stringify({}),
                    metrics: JSON.stringify({})
                  }
          });
        };

        const findRawBucketByDimKey = async (
          dimKey: string
        ): Promise<{ _id: string; expireAt: Date; count: number } | null> => {
          if (backend.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              OpsPerfBucketMongoDoc,
              Model<OpsPerfBucketMongoDoc>
            >(opsPerfBucketMongoCollection);
            const raw = await model.collection.findOne({
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              dimKey
            });
            if (!raw) return null;
            return {
              _id: String(raw._id),
              expireAt: raw.expireAt as Date,
              count: Number((raw.total as { count?: number } | undefined)?.count ?? 0)
            };
          }
          const raw = await getObLogDb()
            .selectFrom(OpsPerfBucketTableName)
            .select(['_id', 'expire_at', 'total'])
            .where('domain', '=', 'dataset.search')
            .where('granularity', '=', '1h')
            .where('bucket_time', '=', hour3)
            .where('dim_key', '=', Buffer.from(dimKey, 'utf8'))
            .executeTakeFirst();
          if (!raw) return null;
          const total = parseJsonIfStr(raw.total) as { count?: number };
          return {
            _id: raw._id,
            expireAt: raw.expire_at,
            count: Number(total.count ?? 0)
          };
        };

        // 清理前共存的过期桶在双引擎下均须从读取排除，并在同键合入时原子重建为新 _id 与新 expireAt
        const expiredBucketId = createEntityId();
        await seedRawExpiredBucket({
          id: expiredBucketId,
          dimKey: 'expired-bucket-before-purge',
          expireAt: new Date(dbNow.getTime() - 1_500),
          count: 9
        });
        const activeOnly = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        expect(activeOnly.map((b) => b.dimKey).sort()).toEqual(
          ['stage-hist-multi-batch', 'stage-hist-omitted'].sort()
        );

        const replacementExpireAt = createFutureExpireAt(hour3, 2);
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: replacementExpireAt,
              dimKey: 'expired-bucket-before-purge',
              dims: searchDims,
              total: { count: 2, errorCount: 0, sumMs: 50, maxMs: 30, hist: { '4': 2 } },
              stages: {},
              metrics: {}
            }
          ]
        });
        const afterReplace = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        const replaced = afterReplace.find((b) => b.dimKey === 'expired-bucket-before-purge');
        expect(replaced).toBeDefined();
        expect(replaced?._id).not.toBe(expiredBucketId);
        expect(replaced?.expireAt).toEqual(replacementExpireAt);
        expect(replaced?.total).toEqual({
          count: 2,
          errorCount: 0,
          sumMs: 50,
          maxMs: 30,
          hist: { '4': 2 }
        });

        // 再次合入有效桶时保留有效桶的首次 _id 与 expireAt
        await repo.mergeBucketIncrements({
          items: [
            {
              domain: 'dataset.search',
              granularity: '1h',
              bucketTime: hour3,
              expireAt: createFutureExpireAt(hour3, 5),
              dimKey: 'expired-bucket-before-purge',
              dims: searchDims,
              total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '1': 1 } },
              stages: {},
              metrics: {}
            }
          ]
        });
        const afterSecondMerge = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        const mergedReplaced = afterSecondMerge.find(
          (b) => b.dimKey === 'expired-bucket-before-purge'
        );
        expect(mergedReplaced?._id).toBe(replaced?._id);
        expect(mergedReplaced?.expireAt).toEqual(replacementExpireAt);
        expect(mergedReplaced?.total.count).toBe(3);

        // 事务回滚时被删除的过期桶必须原样恢复（保留原 _id、原 count=9 与原毫秒 expireAt）
        const rollbackExpiredId = createEntityId();
        const rollbackExpiredAt = new Date(dbNow.getTime() - 1_500);
        await seedRawExpiredBucket({
          id: rollbackExpiredId,
          dimKey: 'expired-bucket-tx-rollback',
          expireAt: rollbackExpiredAt,
          count: 9
        });
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.mergeBucketIncrements({
                items: [
                  {
                    domain: 'dataset.search',
                    granularity: '1h',
                    bucketTime: hour3,
                    expireAt: createFutureExpireAt(hour3, 3),
                    dimKey: 'expired-bucket-tx-rollback',
                    dims: searchDims,
                    total: { count: 2, errorCount: 0, sumMs: 25, maxMs: 15, hist: { '2': 2 } },
                    stages: {},
                    metrics: {}
                  }
                ],
                tx
              });
              const insideTx = await repo.findByDomainSince({
                domain: 'dataset.search',
                granularity: '1h',
                startTime: hour3,
                tx
              });
              const replacedInTx = insideTx.find((b) => b.dimKey === 'expired-bucket-tx-rollback');
              expect(replacedInTx?._id).not.toBe(rollbackExpiredId);
              expect(replacedInTx?.total.count).toBe(2);
              throw new Error('simulated expired bucket tx rollback');
            },
            { dialect: backend.dialect, datasource: 'log' }
          )
        ).rejects.toThrow('simulated expired bucket tx rollback');
        const visibleAfterRollback = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        expect(
          visibleAfterRollback.find((b) => b.dimKey === 'expired-bucket-tx-rollback')
        ).toBeUndefined();
        expect(await findRawBucketByDimKey('expired-bucket-tx-rollback')).toEqual({
          _id: rollbackExpiredId,
          expireAt: rollbackExpiredAt,
          count: 9
        });

        // 多写者并发合入同一过期桶时，旧计数 9 被丢弃且全部 8 个新写入原子累计为 8
        const concurrentExpiredId = createEntityId();
        await seedRawExpiredBucket({
          id: concurrentExpiredId,
          dimKey: 'expired-bucket-concurrent-merge',
          expireAt: new Date(dbNow.getTime() - 1_500),
          count: 9
        });
        const concurrentExpireAt = createFutureExpireAt(hour3, 4);
        await Promise.all(
          Array.from({ length: 8 }, () =>
            repo.mergeBucketIncrements({
              items: [
                {
                  domain: 'dataset.search',
                  granularity: '1h',
                  bucketTime: hour3,
                  expireAt: concurrentExpireAt,
                  dimKey: 'expired-bucket-concurrent-merge',
                  dims: searchDims,
                  total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '1': 1 } },
                  stages: {},
                  metrics: {}
                }
              ]
            })
          )
        );
        const afterConcurrent = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour3
        });
        const concurrentMerged = afterConcurrent.find(
          (b) => b.dimKey === 'expired-bucket-concurrent-merge'
        );
        expect(concurrentMerged).toBeDefined();
        expect(concurrentMerged?._id).not.toBe(concurrentExpiredId);
        expect(concurrentMerged?.expireAt).toEqual(concurrentExpireAt);
        expect(concurrentMerged?.total).toEqual({
          count: 8,
          errorCount: 0,
          sumMs: 80,
          maxMs: 10,
          hist: { '1': 8 }
        });

        // 2. 点路径 / 原型污染键与非法日期原子预校验：整批拒绝且第一条不得部分落盘
        const protoPoisonedStages: Record<
          string,
          {
            count: number;
            errorCount: number;
            sumMs: number;
            maxMs: number;
            hist: Record<string, number>;
          }
        > = {};
        Object.defineProperty(protoPoisonedStages, '__proto__', {
          value: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
          enumerable: true,
          configurable: true,
          writable: true
        });
        for (const badPayload of [
          { stages: { 'bad.path': { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} } } },
          { stages: { $set: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} } } },
          { stages: protoPoisonedStages },
          { stages: { constructor: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} } } },
          { metrics: { 'metric.inject': 1 } },
          { total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '0.1': 1 } } }
        ]) {
          // 从合法写入样本构造运行时异常载荷，验证批次内任一坏项都阻断整批写入。
          const invalidItem: MergeOpsPerfBucketItemWriteInput = {
            domain: 'dataset.rerank',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'model=bad|hasSynonym=false',
            dims: { model: 'bad', hasSynonym: false },
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
            stages: {},
            metrics: {}
          };
          Object.assign(invalidItem, badPayload);
          await expect(
            repo.mergeBucketIncrements({
              items: [
                {
                  domain: 'dataset.rerank',
                  granularity: '1h',
                  bucketTime: hour1,
                  expireAt: createFutureExpireAt(hour1),
                  dimKey: 'model=bge|hasSynonym=false',
                  dims: { model: 'bge', hasSynonym: false },
                  total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
                  stages: {},
                  metrics: {}
                },
                invalidItem
              ]
            })
          ).rejects.toThrow();
        }
        // 严格域写契约拒绝跨域指标与非法 dims 枚举
        for (const badRawBucket of [
          {
            domain: 'dataset.rerank',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'cross-domain-metric',
            dims: { model: 'bad', hasSynonym: false },
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
            stages: {},
            metrics: { droppedEventCount: 1 }
          },
          {
            domain: 'dataset.search',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'bad-enum',
            dims: {
              searchMode: 'invalid_mode',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
            stages: {},
            metrics: {}
          },
          {
            domain: 'dataset.search',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'unknown-stage',
            dims: searchDims,
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
            stages: {
              unknownStage: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }
            },
            metrics: {}
          },
          {
            domain: 'dataset.search',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'non-finite-stage',
            dims: searchDims,
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
            stages: {
              vectorPipeline: { count: Infinity, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }
            },
            metrics: {}
          }
        ]) {
          expect(() => MergeOpsPerfBucketItemWriteSchema.parse(badRawBucket)).toThrow();
        }
        const allBucketStages = Object.fromEntries(
          Object.keys(DatasetSearchBucketStagesSchema.shape).map((key) => [
            key,
            { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 }
          ])
        );
        const parsedAllStagesBucket = MergeOpsPerfBucketItemWriteSchema.parse({
          domain: 'dataset.search',
          granularity: '1h',
          bucketTime: hour2,
          expireAt: createFutureExpireAt(hour2),
          dimKey: 'all-derived-stages',
          dims: searchDims,
          total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10 },
          stages: allBucketStages,
          metrics: {}
        });
        expect(Object.keys(parsedAllStagesBucket.stages)).toEqual(
          Object.keys(DatasetSearchBucketStagesSchema.shape)
        );
        expect(
          await repo.findByDomainSince({ domain: 'dataset.rerank', startTime: hour1 })
        ).toEqual([]);
      });

      it('handles concurrent bucket merge races, transaction commit/rollback, and session boundaries', async () => {
        const dbNow = await getDbServerNow();
        const hour1 = new Date(alignToUtcHour(dbNow).getTime() - 2 * 3600_000);
        const hour2 = new Date(hour1.getTime() + 3600_000);

        const baseEntry = {
          domain: 'dataset.embedding' as const,
          granularity: '1h' as const,
          bucketTime: hour1,
          expireAt: createFutureExpireAt(hour1),
          dimKey: 'model=race-embed',
          dims: { model: 'race-embed' },
          total: { count: 1, errorCount: 0, sumMs: 40, maxMs: 40, hist: { '2': 1 } },
          stages: {},
          metrics: { totalInputs: 2 }
        };

        // 1. 真实并发首次写入同一桶键收敛
        await Promise.all([
          repo.mergeBucketIncrements({ items: [baseEntry] }),
          repo.mergeBucketIncrements({
            items: [
              {
                ...baseEntry,
                total: { count: 2, errorCount: 1, sumMs: 120, maxMs: 80, hist: { '3': 2 } }
              }
            ]
          })
        ]);
        const raced = await repo.findByDomainSince({
          domain: 'dataset.embedding',
          startTime: hour1
        });
        expect(raced).toHaveLength(1);
        expect(raced[0]?.total).toMatchObject({ count: 3, errorCount: 1, sumMs: 160, maxMs: 80 });

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfBucketMongoDoc,
            Model<OpsPerfBucketMongoDoc>
          >(opsPerfBucketMongoCollection);

          let realBucketDupErr: unknown;
          try {
            await model.collection.insertOne({
              _id: new Types.ObjectId(),
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: hour1,
              expireAt: createFutureExpireAt(hour1),
              dimKey: 'model=race-embed',
              dims: { model: 'race-embed' },
              total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
              stages: {},
              metrics: {}
            });
          } catch (err) {
            realBucketDupErr = err;
          }
          expect(isDbUniqueConflictError(realBucketDupErr)).toBe(true);

          // 非事务路径：同批部分过期碰撞仅清理并重试冲突项（baseEntry 不得被重放累加）
          const expiredSiblingId = new Types.ObjectId();
          await model.collection.insertOne({
            _id: expiredSiblingId,
            schemaVersion: 1,
            domain: 'dataset.embedding',
            granularity: '1h',
            bucketTime: hour2,
            expireAt: new Date(dbNow.getTime() - 1_500),
            dimKey: 'model=unique-ok',
            dims: { model: 'unique-ok' },
            total: { count: 9, errorCount: 0, sumMs: 90, maxMs: 20, hist: {} },
            stages: {},
            metrics: {}
          });
          const newEntry = {
            ...baseEntry,
            bucketTime: hour2,
            expireAt: createFutureExpireAt(hour2),
            dimKey: 'model=unique-ok'
          };
          const bulkSpy = vi.spyOn(model, 'bulkWrite');
          const updateSpy = vi.spyOn(model, 'updateOne');
          const deleteSpy = vi.spyOn(model, 'deleteOne');
          const insertSpy = vi.spyOn(model.collection, 'insertOne');
          try {
            await repo.mergeBucketIncrements({ items: [newEntry, baseEntry] });
            expect(bulkSpy).toHaveBeenCalledTimes(3);
            expect(bulkSpy.mock.calls[0]?.[0]).toHaveLength(2);
            expect(bulkSpy.mock.calls[1]?.[0]).toHaveLength(1);
            expect(bulkSpy.mock.calls[2]?.[0]).toHaveLength(1);
            expect(updateSpy).toHaveBeenCalledTimes(0);
            expect(deleteSpy).toHaveBeenCalledTimes(0);
            expect(insertSpy).toHaveBeenCalledTimes(0);
          } finally {
            bulkSpy.mockRestore();
            updateSpy.mockRestore();
            deleteSpy.mockRestore();
            insertSpy.mockRestore();
          }
          expect(
            (await model.collection.findOne({ dimKey: 'model=race-embed' }))?.total?.count
          ).toBe(4);
          const uniqueOkDoc = await model.collection.findOne({ dimKey: 'model=unique-ok' });
          expect(String(uniqueOkDoc?._id)).not.toBe(String(expiredSiblingId));
          expect(uniqueOkDoc?.total?.count).toBe(1);
          expect(uniqueOkDoc?.total?.hist).toEqual({ '2': 1 });
          expect(uniqueOkDoc?.stages).toEqual({});

          // 非事务路径：主键 _id 冲突（非业务唯一键）直接抛 DbUniqueConflictError，不重试不误删
          const existingDoc = await model.collection.findOne({ dimKey: 'model=race-embed' });
          let realIdDupErr: unknown;
          try {
            await model.collection.insertOne({
              _id: existingDoc!._id,
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: hour2,
              expireAt: createFutureExpireAt(hour2),
              dimKey: 'model=pk-dup',
              dims: { model: 'pk-dup' },
              total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
              stages: {},
              metrics: {}
            });
          } catch (err) {
            realIdDupErr = err;
          }
          const pkEntry = { ...baseEntry, dimKey: 'model=pk-miss', dims: { model: 'pk-miss' } };
          const pkBulkErr = Object.assign(new Error('bulkWrite _id duplicate'), {
            code: 11000,
            writeErrors: [
              {
                index: 0,
                code: 11000,
                errmsg: (realIdDupErr as Error).message
              }
            ]
          });
          const pkSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(pkBulkErr);
          try {
            await expect(repo.mergeBucketIncrements({ items: [pkEntry] })).rejects.toBeInstanceOf(
              DbUniqueConflictError
            );
            expect(pkSpy).toHaveBeenCalledTimes(1);
          } finally {
            pkSpy.mockRestore();
          }

          // 非事务路径：无逐项 writeErrors 的网络错误原样传播，不重试
          const networkErr = new Error('Simulated log mongo write timeout');
          const netEntry = { ...baseEntry, dimKey: 'model=net-miss', dims: { model: 'net-miss' } };
          const netSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(networkErr);
          try {
            await expect(repo.mergeBucketIncrements({ items: [netEntry] })).rejects.toThrow(
              'Simulated log mongo write timeout'
            );
            expect(netSpy).toHaveBeenCalledTimes(1);
          } finally {
            netSpy.mockRestore();
          }

          // 非事务路径：携带 writeConcernError 时结果不明确，立即上抛且不重试
          const wcErr = Object.assign(new Error('bulkWrite writeConcernError'), {
            code: 11000,
            writeConcernErrors: [{ code: 64, errmsg: 'waiting for replication timed out' }],
            writeErrors: [
              {
                index: 0,
                code: 11000,
                errmsg: (realBucketDupErr as Error).message
              }
            ]
          });
          const wcSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(wcErr);
          try {
            await expect(repo.mergeBucketIncrements({ items: [netEntry] })).rejects.toBe(wcErr);
            expect(wcSpy).toHaveBeenCalledTimes(1);
          } finally {
            wcSpy.mockRestore();
          }

          // 非事务路径：业务唯一键冲突耗尽 3 次重试后抛 DbUniqueConflictError（3 次 upsert + 2 次 delete）
          const exhaustEntry = {
            ...baseEntry,
            dimKey: 'model=exhaust-miss',
            dims: { model: 'exhaust-miss' }
          };
          const bucketDupBulkErr = Object.assign(new Error('bulkWrite bucket duplicate'), {
            code: 11000,
            writeErrors: [
              {
                index: 0,
                code: 11000,
                errmsg: (realBucketDupErr as Error).message
              }
            ]
          });
          const originalBulkWrite = model.bulkWrite.bind(model);
          const exhaustSpy = vi
            .spyOn(model, 'bulkWrite')
            .mockImplementation(async (ops, options) => {
              if (ops.some((op) => 'updateOne' in op)) {
                throw bucketDupBulkErr;
              }
              return originalBulkWrite(ops, options);
            });
          try {
            await expect(
              repo.mergeBucketIncrements({ items: [exhaustEntry] })
            ).rejects.toBeInstanceOf(DbUniqueConflictError);
            expect(exhaustSpy).toHaveBeenCalledTimes(5);
          } finally {
            exhaustSpy.mockRestore();
          }

          // 活跃事务路径：唯一键冲突直接抛出并由 runInTransaction 分类，不在方法内部吞错重试
          const txEntry = { ...baseEntry, dimKey: 'model=tx-dup', dims: { model: 'tx-dup' } };
          const txDupSpy = vi
            .spyOn(model.collection, 'insertOne')
            .mockRejectedValueOnce(realBucketDupErr);
          try {
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.mergeBucketIncrements({ items: [txEntry], tx });
                },
                { datasource: 'log', maxConflictRetries: 0 }
              )
            ).rejects.toBeInstanceOf(DbTransactionConflictError);
            expect(txDupSpy).toHaveBeenCalledTimes(1);
          } finally {
            txDupSpy.mockRestore();
          }

          const nonTxSession = await model.db.startSession();
          try {
            const { session: managedLogNonTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'log',
              nativeTx: nonTxSession
            });
            await repo.mergeBucketIncrements({
              items: [
                { ...baseEntry, dimKey: 'model=non-tx-session', dims: { model: 'non-tx-session' } }
              ],
              tx: managedLogNonTx
            });
            expect(
              (
                await repo.findByDomainSince({
                  domain: 'dataset.embedding',
                  startTime: hour1,
                  tx: managedLogNonTx
                })
              ).some((b) => b.dimKey === 'model=non-tx-session')
            ).toBe(true);
          } finally {
            await nonTxSession.endSession();
          }
        }

        // log 事务提交与回滚闭环（双引擎一致）
        await runInTransaction(
          async (tx) => {
            expect(tx.datasource).toBe('log');
            await repo.mergeBucketIncrements({
              items: [
                {
                  ...baseEntry,
                  dimKey: 'model=tx-commit',
                  dims: { model: 'tx-commit' }
                }
              ],
              tx
            });
            const inTx = await repo.findByDomainSince({
              domain: 'dataset.embedding',
              startTime: hour1,
              tx,
              useReadReplica: true
            });
            expect(inTx.some((b) => b.dimKey === 'model=tx-commit')).toBe(true);
          },
          { datasource: 'log' }
        );
        expect(
          (await repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1 })).some(
            (b) => b.dimKey === 'model=tx-commit'
          )
        ).toBe(true);

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.mergeBucketIncrements({
                items: [
                  {
                    ...baseEntry,
                    dimKey: 'model=tx-rollback',
                    dims: { model: 'tx-rollback' }
                  }
                ],
                tx
              });
              throw new Error('simulated bucket tx rollback');
            },
            { datasource: 'log' }
          )
        ).rejects.toThrow('simulated bucket tx rollback');
        expect(
          (await repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1 })).some(
            (b) => b.dimKey === 'model=tx-rollback'
          )
        ).toBe(false);

        const foreignDialectTx = createManagedDbSession({
          dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'log',
          nativeTx: { engine: 'foreign-mock' }
        }).session;
        await expect(
          repo.mergeBucketIncrements({ items: [], tx: foreignDialectTx })
        ).rejects.toThrow(/dialect mismatch/i);

        // main DbSession 必须被拒绝（含空 items 短路路径）
        await runInTransaction(
          async (mainTx) => {
            await expect(repo.mergeBucketIncrements({ items: [], tx: mainTx })).rejects.toThrow(
              /datasource mismatch/i
            );
            await expect(
              repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1, tx: mainTx })
            ).rejects.toThrow(/datasource mismatch/i);
          },
          { datasource: 'main' }
        );
      });

      it('normalizes legacy nullish documents and warns-and-skips corrupted rows on read', async () => {
        const dbNow = await getDbServerNow();
        const hour1 = alignToUtcHour(dbNow);
        const legacyId = new Types.ObjectId();

        // 直接通过 ReadSchema 验证历史缺失/null granularity 归一与未知非空 granularity 回退
        expect(
          OpsPerfBucketDomainReadSchema.parse({
            _id: String(legacyId),
            domain: 'dataset.search',
            granularity: null,
            bucketTime: hour1,
            expireAt: createFutureExpireAt(hour1),
            dimKey: 'null_granularity',
            dims: null,
            total: null,
            stages: null,
            metrics: null
          }).granularity
        ).toBe('1h');
        expect(
          OpsPerfBucketDomainReadSchema.parse({
            _id: String(legacyId),
            domain: 'dataset.search',
            granularity: '1d',
            bucketTime: hour1,
            expireAt: createFutureExpireAt(hour1),
            dimKey: 'future_granularity',
            dims: null,
            total: null,
            stages: null,
            metrics: null
          }).granularity
        ).toBe('unknown');
        const validWriteBucket = MergeOpsPerfBucketItemWriteSchema.safeParse({
          domain: 'dataset.embedding',
          granularity: '1h',
          bucketTime: hour1,
          expireAt: createFutureExpireAt(hour1),
          dimKey: 'valid_granularity',
          dims: { model: 'bge' },
          total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }
        });
        expect(validWriteBucket.success).toBe(true);

        const invalidWriteBucket = MergeOpsPerfBucketItemWriteSchema.safeParse({
          domain: 'dataset.embedding',
          granularity: '1d',
          bucketTime: hour1,
          expireAt: createFutureExpireAt(hour1),
          dimKey: 'invalid_granularity',
          dims: { model: 'bge' },
          total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }
        });
        expect(invalidWriteBucket.success).toBe(false);
        if (!invalidWriteBucket.success) {
          expect(invalidWriteBucket.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ code: 'invalid_value', path: ['granularity'] })
            ])
          );
        }

        await ctx.insertRawRow({
          table: OpsPerfBucketCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: legacyId,
                  schemaVersion: null,
                  domain: 'dataset.search',
                  granularity: '1h',
                  bucketTime: hour1,
                  expireAt: createFutureExpireAt(hour1),
                  dimKey: 'legacy_nulls',
                  dims: {
                    searchMode: 'legacyRemovedMode',
                    indexScale: null,
                    usingReRank: null,
                    usingExtension: null,
                    searchEngine: null
                  },
                  total: { count: 2, errorCount: null, sumMs: 200, maxMs: 120, hist: null },
                  stages: {
                    filter: null,
                    vectorRecall: { count: 1, errorCount: null, sumMs: 50, maxMs: 50, hist: null }
                  },
                  metrics: { pgHnswCount: null, rerankFallbackCount: 1 }
                }
              : {
                  _id: legacyId.toHexString(),
                  schema_version: 1,
                  domain: 'dataset.search',
                  granularity: '1h',
                  bucket_time: hour1,
                  expire_at: createFutureExpireAt(hour1),
                  dim_key: Buffer.from('legacy_nulls', 'utf8'),
                  dim_search_mode: 'legacyRemovedMode',
                  dim_index_scale: null,
                  dims: JSON.stringify({
                    searchMode: 'legacyRemovedMode',
                    indexScale: null,
                    usingReRank: null,
                    usingExtension: null,
                    searchEngine: null
                  }),
                  total: JSON.stringify({
                    count: 2,
                    errorCount: null,
                    sumMs: 200,
                    maxMs: 120,
                    hist: null
                  }),
                  stages: JSON.stringify({
                    filter: null,
                    vectorRecall: { count: 1, errorCount: null, sumMs: 50, maxMs: 50, hist: null }
                  }),
                  metrics: JSON.stringify({ pgHnswCount: null, rerankFallbackCount: 1 })
                }
        });

        // 损坏记录（同索引前缀被查询命中后，由 parseRepoRows 隔离跳过）
        await ctx.insertRawRow({
          table: OpsPerfBucketCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  domain: 'dataset.search',
                  granularity: '1h',
                  bucketTime: hour1,
                  expireAt: hour1.toISOString(),
                  dimKey: 'corrupted_date',
                  dims: {},
                  total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }
                }
              : {
                  _id: createEntityId(),
                  schema_version: 1,
                  domain: 'dataset.search',
                  granularity: '1h',
                  bucket_time: hour1,
                  expire_at: createFutureExpireAt(hour1),
                  dim_key: Buffer.from('corrupted_total', 'utf8'),
                  dims: JSON.stringify({}),
                  total: JSON.stringify('corrupted-total-string')
                }
        });

        const rows = await repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime: hour1
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual({
          _id: String(legacyId),
          schemaVersion: 1,
          domain: 'dataset.search',
          granularity: '1h',
          bucketTime: hour1,
          expireAt: expect.any(Date),
          dimKey: 'legacy_nulls',
          dims: {
            searchMode: 'unknown',
            indexScale: 'unknown',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'unknown'
          },
          total: { count: 2, errorCount: 0, sumMs: 200, maxMs: 120, hist: {} },
          stages: {
            filter: undefined,
            vectorRecall: { count: 1, errorCount: 0, sumMs: 50, maxMs: 50, hist: undefined }
          },
          metrics: {
            pgHnswCount: undefined,
            rerankFallbackCount: 1
          }
        });
      });

      if (backend.dialect === 'mongo') {
        it('isolates corrupt expireAt siblings within a chunk and across chunks without mutating corrupt docs', async () => {
          const dbNow = await getDbServerNow();
          const hour1 = alignToUtcHour(dbNow);
          const model = getDbRuntime().bindMongoModel<
            OpsPerfBucketMongoDoc,
            Model<OpsPerfBucketMongoDoc>
          >(opsPerfBucketMongoCollection);

          const buildEmbeddingItem = (dimKey: string): MergeOpsPerfBucketItemWriteInput => ({
            domain: 'dataset.embedding',
            granularity: '1h',
            bucketTime: hour1,
            expireAt: createFutureExpireAt(hour1),
            dimKey,
            dims: { model: dimKey },
            total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: { '1': 1 } },
            stages: {},
            metrics: {}
          });

          for (const [label, corruptExpireAt] of [
            ['null', null],
            ['str', 'invalid-date-str'],
            ['arr', [createFutureExpireAt(hour1)]]
          ] as const) {
            await ctx.clearAll();
            const corruptId = new Types.ObjectId();
            const corruptKey = `corrupt-${label}-b`;
            await model.db.collection(OpsPerfBucketCollectionName).insertOne({
              _id: corruptId,
              schemaVersion: 1,
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: hour1,
              expireAt: corruptExpireAt,
              dimKey: corruptKey,
              dims: { model: corruptKey },
              total: { count: 7, errorCount: 0, sumMs: 70, maxMs: 10, hist: {} },
              stages: {},
              metrics: {}
            });

            await expect(
              repo.mergeBucketIncrements({
                items: [
                  buildEmbeddingItem(`good-${label}-a`),
                  buildEmbeddingItem(corruptKey),
                  buildEmbeddingItem(`good-${label}-c`)
                ]
              })
            ).rejects.toBeInstanceOf(DbUniqueConflictError);

            const docA = await model.collection.findOne({ dimKey: `good-${label}-a` });
            const docC = await model.collection.findOne({ dimKey: `good-${label}-c` });
            const docB = await model.collection.findOne({ dimKey: corruptKey });
            expect(docA?.total?.count).toBe(1);
            expect(docC?.total?.count).toBe(1);
            expect(docB?._id).toEqual(corruptId);
            expect(docB?.expireAt).toEqual(corruptExpireAt);
            expect(docB?.total?.count).toBe(7);
          }

          // 跨分片隔离：第 1 片含损坏键 b（索引 1），第 2 片（索引 500）仍须正常落盘
          await ctx.clearAll();
          const crossChunkCorruptId = new Types.ObjectId();
          const crossChunkCorruptKey = 'item-0001';
          await model.db.collection(OpsPerfBucketCollectionName).insertOne({
            _id: crossChunkCorruptId,
            schemaVersion: 1,
            domain: 'dataset.embedding',
            granularity: '1h',
            bucketTime: hour1,
            expireAt: 'invalid-date-str',
            dimKey: crossChunkCorruptKey,
            dims: { model: crossChunkCorruptKey },
            total: { count: 7, errorCount: 0, sumMs: 70, maxMs: 10, hist: {} },
            stages: {},
            metrics: {}
          });

          const crossChunkItems = Array.from({ length: 501 }, (_, idx) =>
            buildEmbeddingItem(`item-${String(idx).padStart(4, '0')}`)
          );
          await expect(
            repo.mergeBucketIncrements({ items: crossChunkItems })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);

          const chunk2Doc = await model.collection.findOne({ dimKey: 'item-0500' });
          const crossCorruptDoc = await model.collection.findOne({ dimKey: crossChunkCorruptKey });
          expect(chunk2Doc?.total?.count).toBe(1);
          expect(crossCorruptDoc?._id).toEqual(crossChunkCorruptId);
          expect(crossCorruptDoc?.expireAt).toBe('invalid-date-str');
          expect(crossCorruptDoc?.total?.count).toBe(7);
          expect(await model.collection.countDocuments({})).toBe(501);
        });

        it('batches 501 distinct keys into 2 unordered bulkWrite calls per merge without serial round-trips', async () => {
          const dbNow = await getDbServerNow();
          const hour1 = alignToUtcHour(dbNow);
          const model = getDbRuntime().bindMongoModel<
            OpsPerfBucketMongoDoc,
            Model<OpsPerfBucketMongoDoc>
          >(opsPerfBucketMongoCollection);

          const items: MergeOpsPerfBucketItemWriteInput[] = Array.from(
            { length: 501 },
            (_, idx) => ({
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: hour1,
              expireAt: createFutureExpireAt(hour1),
              dimKey: `batch-${String(idx).padStart(4, '0')}`,
              dims: { model: `batch-${String(idx).padStart(4, '0')}` },
              total: { count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} },
              stages: {},
              metrics: {}
            })
          );

          const bulkSpy = vi.spyOn(model, 'bulkWrite');
          const updateSpy = vi.spyOn(model, 'updateOne');
          const deleteSpy = vi.spyOn(model, 'deleteOne');
          const insertSpy = vi.spyOn(model.collection, 'insertOne');
          try {
            await repo.mergeBucketIncrements({ items });
            expect(bulkSpy).toHaveBeenCalledTimes(2);
            expect(updateSpy).toHaveBeenCalledTimes(0);
            expect(deleteSpy).toHaveBeenCalledTimes(0);
            expect(insertSpy).toHaveBeenCalledTimes(0);

            const insertedDocs = await model.collection.find({}).toArray();
            expect(insertedDocs).toHaveLength(501);
            expect(insertedDocs.every((doc) => doc.total?.count === 1)).toBe(true);
            expect(insertedDocs[0]?.total?.hist).toEqual({});
            expect(insertedDocs[0]?.stages).toEqual({});
            expect(insertedDocs[0]?.metrics).toEqual({});

            await repo.mergeBucketIncrements({ items });
            expect(bulkSpy).toHaveBeenCalledTimes(4);
            expect(updateSpy).toHaveBeenCalledTimes(0);
            expect(deleteSpy).toHaveBeenCalledTimes(0);
            expect(insertSpy).toHaveBeenCalledTimes(0);
          } finally {
            bulkSpy.mockRestore();
            updateSpy.mockRestore();
            deleteSpy.mockRestore();
            insertSpy.mockRestore();
          }

          const mergedDocs = await model.collection.find({}).toArray();
          expect(mergedDocs).toHaveLength(501);
          const totalCount = mergedDocs.reduce((sum, doc) => sum + (doc.total?.count ?? 0), 0);
          expect(totalCount).toBe(1002);
        });
      }

      it('distinguishes trailing-space dimKey values across separate calls, same batches, retries, and expired reclamation', async () => {
        const dbNow = await getDbServerNow();
        const hour1 = alignToUtcHour(dbNow);
        const makeItem = (
          dimKey: string,
          count: number,
          expireAt = createFutureExpireAt(hour1)
        ) => ({
          domain: 'dataset.embedding' as const,
          granularity: '1h' as const,
          bucketTime: hour1,
          expireAt,
          dimKey,
          dims: { model: dimKey },
          total: { count, errorCount: 0, sumMs: count * 10, maxMs: 10, hist: {} },
          stages: {},
          metrics: {}
        });

        // 1. 分两次写入仅差尾空格的 dimKey
        await repo.mergeBucketIncrements({ items: [makeItem('model=abc', 1)] });
        await repo.mergeBucketIncrements({ items: [makeItem('model=abc ', 1)] });

        // 2. 同批写入另一组仅差尾空格的 dimKey
        await repo.mergeBucketIncrements({
          items: [makeItem('model=batch', 1), makeItem('model=batch ', 1)]
        });

        // 3. 同键重试仅累加精确匹配行，不影响尾空格邻键
        await repo.mergeBucketIncrements({ items: [makeItem('model=abc', 1)] });

        const distinctRows = await repo.findByDomainSince({
          domain: 'dataset.embedding',
          granularity: '1h',
          startTime: hour1
        });
        expect(
          distinctRows
            .map((row) => ({ dimKey: row.dimKey, count: row.total.count }))
            .sort((a, b) => Buffer.compare(Buffer.from(a.dimKey), Buffer.from(b.dimKey)))
        ).toEqual([
          { dimKey: 'model=abc', count: 2 },
          { dimKey: 'model=abc ', count: 1 },
          { dimKey: 'model=batch', count: 1 },
          { dimKey: 'model=batch ', count: 1 }
        ]);

        // 4. 过期占位回收必须按原始字节精确限定，双向均不影响相邻活跃键
        const seedRawEmbeddingBucket = async ({
          id,
          dimKey,
          expireAt,
          count
        }: {
          id: string;
          dimKey: string;
          expireAt: Date;
          count: number;
        }) => {
          await ctx.insertRawRow({
            table: OpsPerfBucketCollectionName,
            row:
              backend.dialect === 'mongo'
                ? {
                    _id: new Types.ObjectId(id),
                    schemaVersion: 1,
                    domain: 'dataset.embedding',
                    granularity: '1h',
                    bucketTime: hour1,
                    expireAt,
                    dimKey,
                    dims: { model: dimKey },
                    total: { count, errorCount: 0, sumMs: count * 10, maxMs: 10, hist: {} },
                    stages: {},
                    metrics: {}
                  }
                : {
                    _id: id,
                    schema_version: 1,
                    domain: 'dataset.embedding',
                    granularity: '1h',
                    bucket_time: hour1,
                    expire_at: expireAt,
                    dim_key: Buffer.from(dimKey, 'utf8'),
                    dim_search_mode: null,
                    dim_index_scale: null,
                    dims: JSON.stringify({ model: dimKey }),
                    total: JSON.stringify({
                      count,
                      errorCount: 0,
                      sumMs: count * 10,
                      maxMs: 10,
                      hist: {}
                    }),
                    stages: JSON.stringify({}),
                    metrics: JSON.stringify({})
                  }
          });
        };

        const expiredNoSpaceId = createEntityId();
        const activeWithSpaceId = createEntityId();
        const activeNoSpaceId = createEntityId();
        const expiredWithSpaceId = createEntityId();
        const pastExpireAt = new Date(dbNow.getTime() - 1_500);
        const futureExpireAt = createFutureExpireAt(hour1, 2);

        await seedRawEmbeddingBucket({
          id: expiredNoSpaceId,
          dimKey: 'model=exp',
          expireAt: pastExpireAt,
          count: 9
        });
        await seedRawEmbeddingBucket({
          id: activeWithSpaceId,
          dimKey: 'model=exp ',
          expireAt: futureExpireAt,
          count: 4
        });
        await seedRawEmbeddingBucket({
          id: activeNoSpaceId,
          dimKey: 'model=exp2',
          expireAt: futureExpireAt,
          count: 5
        });
        await seedRawEmbeddingBucket({
          id: expiredWithSpaceId,
          dimKey: 'model=exp2 ',
          expireAt: pastExpireAt,
          count: 8
        });

        await repo.mergeBucketIncrements({
          items: [makeItem('model=exp', 2, futureExpireAt)]
        });
        await repo.mergeBucketIncrements({
          items: [makeItem('model=exp2 ', 3, futureExpireAt)]
        });

        const afterReclaim = await repo.findByDomainSince({
          domain: 'dataset.embedding',
          granularity: '1h',
          startTime: hour1
        });
        const expNoSpace = afterReclaim.find((row) => row.dimKey === 'model=exp');
        const expWithSpace = afterReclaim.find((row) => row.dimKey === 'model=exp ');
        const exp2NoSpace = afterReclaim.find((row) => row.dimKey === 'model=exp2');
        const exp2WithSpace = afterReclaim.find((row) => row.dimKey === 'model=exp2 ');

        expect(expNoSpace).toBeDefined();
        expect(expNoSpace?._id).not.toBe(expiredNoSpaceId);
        expect(expNoSpace?.total.count).toBe(2);

        expect(expWithSpace?._id).toBe(activeWithSpaceId);
        expect(expWithSpace?.total.count).toBe(4);

        expect(exp2NoSpace?._id).toBe(activeNoSpaceId);
        expect(exp2NoSpace?.total.count).toBe(5);

        expect(exp2WithSpace).toBeDefined();
        expect(exp2WithSpace?._id).not.toBe(expiredWithSpaceId);
        expect(exp2WithSpace?.total.count).toBe(3);
      });
    });
  }
});

describe('OpsPerfBucketRepository separate log database, legacy index upgrade, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes exclusively to logClient in logMode=separate, upgrades legacy indexes in-place, and hits domain_1_granularity_1_bucketTime_-1 IXSCAN', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;

      // 1. 验证旧版 2-arg model('ops_perf_buckets', legacySchema) 物理集合名完全一致（在隔离 Mongoose 实例上校验避免污染 DAL binder）
      const legacyProbeClient = new Mongoose();
      const legacyModel = legacyProbeClient.model('ops_perf_buckets', buildLegacyBucketSchema());
      expect(legacyModel.collection.name).toBe(OpsPerfBucketCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: logClient,
        collection: opsPerfBucketMongoCollection,
        legacyIndexes: [
          {
            key: { domain: 1, granularity: 1, bucketTime: 1, dimKey: 1 },
            options: { unique: true }
          },
          { key: { domain: 1, granularity: 1, bucketTime: -1 } },
          { key: { expireAt: 1 }, options: { expireAfterSeconds: 0 } }
        ]
      });
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'domain_1_granularity_1_bucketTime_-1',
        'domain_1_granularity_1_bucketTime_1_dimKey_1',
        'expireAt_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: logClient,
        collections: [opsPerfBucketMongoCollection],
        datasource: 'log'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 2. 写入样本到 logClient，验证 mainDb 无 ops_perf_buckets 集合，且 explain 命中 domain_1_granularity_1_bucketTime_-1
      const repo = injectRepo(OpsPerfBucketRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const baseHour = new Date(dbNow.getTime());
      baseHour.setUTCMinutes(0, 0, 0);

      await repo.mergeBucketIncrements({
        items: Array.from({ length: 12 }, (_, idx): MergeOpsPerfBucketItemWriteInput => {
          const bucketTime = new Date(baseHour.getTime() - idx * 3600_000);
          return {
            granularity: '1h' as const,
            bucketTime,
            expireAt: createFutureExpireAt(bucketTime),
            dimKey: `dim_${idx}`,
            ...(idx % 2 === 0
              ? {
                  domain: 'dataset.search' as const,
                  dims: {
                    searchMode: 'mixedRecall' as const,
                    indexScale: 'm_100k' as const,
                    usingReRank: true,
                    usingExtension: false,
                    searchEngine: 'pg' as const
                  }
                }
              : {
                  domain: 'dataset.embedding' as const,
                  dims: { model: 'text-embedding-3-small' }
                }),
            total: { count: idx + 1, errorCount: 0, sumMs: 100, maxMs: 50, hist: { '3': 1 } },
            stages: {},
            metrics: {}
          };
        })
      });

      expect(await mainDb.listCollections({ name: OpsPerfBucketCollectionName }).toArray()).toEqual(
        []
      );
      expect(await logDb.collection(OpsPerfBucketCollectionName).countDocuments()).toBe(12);

      const boundModel = harness.getModel(opsPerfBucketMongoCollection);
      const explained = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () =>
          repo.findByDomainSince({
            domain: 'dataset.search',
            granularity: '1h',
            startTime: new Date(baseHour.getTime() - 6 * 3600_000)
          })
      });
      expect(explained.explain.hasCollscan).toBe(false);
      expect(explained.explain.hasSort).toBe(false);
      expect(explained.explain.usesIndex('domain_1_granularity_1_bucketTime_-1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes reads, writes, and transactions exclusively to logDb under OceanBase logMode=separate and rejects foreign sessions', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for separate logMode test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [OpsPerfBucketTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(OPS_PERF_BUCKET_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ${OpsPerfBucketTableName}
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(OpsPerfBucketRepoToken);
      const hour1 = alignToUtcHour(new Date());
      const entry = {
        domain: 'dataset.embedding' as const,
        granularity: '1h' as const,
        bucketTime: hour1,
        expireAt: createFutureExpireAt(hour1),
        dimKey: 'model=ob-separate',
        dims: { model: 'ob-separate' },
        total: { count: 1, errorCount: 0, sumMs: 50, maxMs: 50, hist: {} },
        stages: {},
        metrics: {}
      };

      await repo.mergeBucketIncrements({ items: [entry] });
      const rowsInLog = await sql<{ _id: string }>`
        SELECT \`_id\` FROM \`ops_perf_buckets\` WHERE \`dim_key\` = ${Buffer.from('model=ob-separate', 'utf8')}
      `.execute(harness.logDb);
      expect(rowsInLog.rows).toHaveLength(1);

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.mergeBucketIncrements({
            items: [{ ...entry, dimKey: 'model=ob-sep-commit', dims: { model: 'ob-sep-commit' } }],
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect(
        (await repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1 })).map(
          (b) => b.dimKey
        )
      ).toEqual(expect.arrayContaining(['model=ob-separate', 'model=ob-sep-commit']));

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.mergeBucketIncrements({
              items: [{ ...entry, dimKey: 'model=ob-sep-rb', dims: { model: 'ob-sep-rb' } }],
              tx: logTx
            });
            throw new Error('simulated ob separate bucket rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate bucket rollback');
      expect(
        (await repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1 })).some(
          (b) => b.dimKey === 'model=ob-sep-rb'
        )
      ).toBe(false);

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(repo.mergeBucketIncrements({ items: [], tx: mainTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.findByDomainSince({ domain: 'dataset.embedding', startTime: hour1, tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
        },
        { dialect: 'oceanbase', datasource: 'main' }
      );

      const foreignMongoSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: { engine: 'mongo-mock' }
      }).session;
      await expect(
        repo.findByDomainSince({
          domain: 'dataset.embedding',
          startTime: hour1,
          tx: foreignMongoSession
        })
      ).rejects.toThrow(/dialect mismatch/i);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('uses expected SeekDB indexes in EXPLAIN for core bucket lookup and merge lock queries', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for opsPerfBucket EXPLAIN test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [OpsPerfBucketTableName],
      ddls: [OPS_PERF_BUCKET_OCEANBASE_DDL]
    });

    try {
      const obLogDb = getOceanBaseExecutor<OpsPerfBucketsDatabase>({
        runtime: getDbRuntime('oceanbase'),
        datasource: 'log'
      });
      const repo = injectRepo(OpsPerfBucketRepoToken);
      const baseHour = alignToUtcHour(new Date());
      const expireAt = createFutureExpireAt(baseHour);

      await obLogDb
        .insertInto(OpsPerfBucketTableName)
        .values(
          Array.from({ length: 120 }, (_, idx) => {
            const domain =
              idx % 4 === 0
                ? 'dataset.search'
                : idx % 4 === 1
                  ? 'dataset.embedding'
                  : idx % 4 === 2
                    ? 'dataset.rerank'
                    : 'dataset.queryExtension';
            const granularity = idx % 2 === 0 ? '1h' : '1d';
            return {
              _id: createEntityId(),
              schema_version: 1,
              domain,
              granularity,
              bucket_time: new Date(baseHour.getTime() - idx * 3_600_000),
              expire_at: expireAt,
              dim_key: Buffer.from(`noise-dim-${idx}`, 'utf8'),
              dim_search_mode: idx % 3 === 0 ? 'embedding' : 'mixedRecall',
              dim_index_scale: idx % 5 === 0 ? 's_10k' : 'm_100k',
              dims: JSON.stringify({
                searchMode: idx % 3 === 0 ? 'embedding' : 'mixedRecall',
                indexScale: idx % 5 === 0 ? 's_10k' : 'm_100k'
              }),
              total: JSON.stringify({ count: 1, errorCount: 0, sumMs: 10, maxMs: 10, hist: {} }),
              stages: JSON.stringify({}),
              metrics: JSON.stringify({})
            };
          })
        )
        .execute();

      // 预置匹配的活跃桶与过期桶，确保合并 UPDATE 与过期 DELETE 真实执行并被 EXPLAIN 覆盖。
      await obLogDb
        .insertInto(OpsPerfBucketTableName)
        .values([
          {
            _id: createEntityId(),
            schema_version: 1,
            domain: 'dataset.search',
            granularity: '1h',
            bucket_time: baseHour,
            expire_at: expireAt,
            dim_key: Buffer.from('explain-lock-dim', 'utf8'),
            dim_search_mode: 'embedding',
            dim_index_scale: 's_10k',
            dims: JSON.stringify({
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            }),
            total: JSON.stringify({ count: 2, errorCount: 0, sumMs: 20, maxMs: 12, hist: {} }),
            stages: JSON.stringify({}),
            metrics: JSON.stringify({})
          },
          {
            _id: createEntityId(),
            schema_version: 1,
            domain: 'dataset.search',
            granularity: '1h',
            bucket_time: baseHour,
            expire_at: new Date(baseHour.getTime() - 3_600_000),
            dim_key: Buffer.from('explain-expired-dim', 'utf8'),
            dim_search_mode: 'embedding',
            dim_index_scale: 's_10k',
            dims: JSON.stringify({
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            }),
            total: JSON.stringify({ count: 1, errorCount: 0, sumMs: 5, maxMs: 5, hist: {} }),
            stages: JSON.stringify({}),
            metrics: JSON.stringify({})
          }
        ])
        .execute();

      await sql`ANALYZE TABLE \`ops_perf_buckets\``.execute(obLogDb);

      const explainCapture = createOceanBaseExplainCapture<OpsPerfBucketsDatabase>({
        executor: obLogDb,
        repoToken: OpsPerfBucketRepoToken,
        datasource: 'log'
      });

      const startTime = new Date(baseHour.getTime() - 2 * 3_600_000);
      const rangeQueries = await explainCapture.captureNonTx(() =>
        repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime
        })
      );
      const rangePlans = await explainCapture.explainQueries(rangeQueries);
      const rangePlan = rangePlans.find((item) =>
        item.sql.toLowerCase().includes('from `ops_perf_buckets`')
      );
      expect(rangePlan).toBeDefined();
      expect(rangePlan!.plan).toContain('fg_ops_perf_bkt_dom_g_bt');
      expect(rangePlan!.plan).not.toContain('TABLE FULL SCAN');

      const dimsQueries = await explainCapture.captureNonTx(() =>
        repo.findByDomainSince({
          domain: 'dataset.search',
          granularity: '1h',
          startTime,
          searchMode: 'embedding',
          indexScale: 's_10k'
        })
      );
      const dimsPlans = await explainCapture.explainQueries(dimsQueries);
      const dimsPlan = dimsPlans.find((item) =>
        item.sql.includes('`dim_search_mode` = CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin')
      );
      expect(dimsPlan).toBeDefined();
      expect(dimsPlan!.plan).toMatch(/fg_ops_perf_bkt_dom_dims|fg_ops_perf_bkt_dom_g_bt/);
      expect(dimsPlan!.plan).not.toContain('TABLE FULL SCAN');

      const baseTarget = {
        domain: 'dataset.search' as const,
        granularity: '1h' as const,
        bucketTime: baseHour,
        expireAt,
        dims: {
          searchMode: 'embedding' as const,
          indexScale: 's_10k' as const,
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'pg' as const
        },
        total: { count: 1, errorCount: 0, sumMs: 12, maxMs: 12, hist: {} },
        stages: {},
        metrics: {}
      };
      const txQueries = await explainCapture.captureRolledBackTx((tx) =>
        repo.mergeBucketIncrements({
          items: [
            { ...baseTarget, dimKey: 'explain-lock-dim' },
            { ...baseTarget, dimKey: 'explain-expired-dim' }
          ],
          tx
        })
      );
      const txPlans = await explainCapture.explainQueries(txQueries);
      const lockPlan = txPlans.find((item) => item.sql.toLowerCase().includes('for update'));
      const updatePlan = txPlans.find((item) =>
        item.sql.trimStart().toLowerCase().startsWith('update')
      );
      const deletePlan = txPlans.find((item) =>
        item.sql.trimStart().toLowerCase().startsWith('delete')
      );
      expect(lockPlan, 'missing FOR UPDATE SELECT plan').toBeDefined();
      expect(updatePlan, 'missing merge UPDATE plan').toBeDefined();
      expect(deletePlan, 'missing expired DELETE plan').toBeDefined();
      expect(lockPlan!.plan).toContain('fg_ops_perf_bkt_uq');
      expect(updatePlan!.plan).toContain('TABLE GET');
      expect(updatePlan!.plan).toContain('range_key([ops_perf_buckets._id])');
      expect(deletePlan!.plan).toContain('fg_ops_perf_bkt_uq');
      for (const entry of txPlans) {
        expect(entry.plan).not.toContain('TABLE FULL SCAN');
      }

      // NO_BACKSLASH_ESCAPES 会话内新写 + 再次合并（含 " 与 \ 的 model/dimKey JSON 载荷）验证零 ERROR 3140 与字节无损。
      const modeDimKey = 'model=emb"a\\b';
      const modeModel = 'emb"a\\b';
      const modeHour = alignToUtcHour(new Date(baseHour.getTime() + 2 * 3_600_000));
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor<OpsPerfBucketsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log',
            tx
          });
          const prevModeRes = await sql<{ mode: string }>`
            SELECT @@SESSION.sql_mode AS \`mode\`
          `.execute(txDb);
          const prevMode = prevModeRes.rows[0]?.mode ?? '';
          await sql`
            SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
          `.execute(txDb);
          try {
            const embItem: MergeOpsPerfBucketItemWriteInput = {
              domain: 'dataset.embedding',
              granularity: '1h',
              bucketTime: modeHour,
              expireAt: createFutureExpireAt(modeHour),
              dimKey: modeDimKey,
              dims: { model: modeModel },
              total: { count: 2, errorCount: 0, sumMs: 20, maxMs: 12, hist: {} },
              stages: {},
              metrics: {}
            };
            await repo.mergeBucketIncrements({ items: [embItem], tx });
            await repo.mergeBucketIncrements({ items: [embItem], tx });
          } finally {
            await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
          }
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      const modeBuckets = await repo.findByDomainSince({
        domain: 'dataset.embedding',
        granularity: '1h',
        startTime: modeHour
      });
      const matchedBucket = modeBuckets.find((row) => row.dimKey === modeDimKey);
      expect(matchedBucket?.dims.model).toBe(modeModel);
      expect(matchedBucket?.total.count).toBe(4);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
