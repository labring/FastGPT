import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { MAX_UTC_TIMESTAMP_OFFSET_MS } from '@fastgpt/dal/db/parse';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  assertLegacyMongoIndexUpgradeInPlace,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  getCurrentMongoServerTime,
  getMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { CountLimitRepoToken } from '@fastgpt/dal/db/repos/countLimit/repo';
import {
  COUNT_LIMIT_TTL_MS,
  DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT
} from '@fastgpt/dal/db/repos/countLimit/repo.type';
import {
  CountLimitCollectionName,
  countLimitMongoCollection,
  type CountLimitMongoDoc
} from '../../../../db/repos/countLimit/mongo/schema';
import {
  COUNT_LIMIT_OCEANBASE_DDL,
  CountLimitTableName,
  type CountLimitDatabase
} from '../../../../db/repos/countLimit/oceanbase/table';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 构造相对真实墙钟未来 1 小时的基准时间，仅用于大批量 `deleteExpiredBefore({ before })` 分批测试，
 * 避免后台 30 天 TTL 巡检干扰夹具。
 */
const createLogicalBaseTime = () => new Date(Date.now() + 60 * 60 * 1000);

const getBackendServerNow = async (ctx: ContractBackendContext): Promise<Date> => {
  if (ctx.dialect === 'mongo') {
    return getCurrentMongoServerTime(countLimitMongoCollection);
  }
  const db = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main' });
  const res = await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(db);
  return res.rows[0].now;
};

const setBackendCreateTime = async ({
  ctx,
  id,
  createTime
}: {
  ctx: ContractBackendContext;
  id: string;
  createTime: Date;
}): Promise<void> => {
  if (ctx.dialect === 'mongo') {
    const boundModel = getDbRuntime().bindMongoModel<CountLimitMongoDoc, Model<CountLimitMongoDoc>>(
      countLimitMongoCollection
    );
    await boundModel.updateOne({ _id: new Types.ObjectId(id) }, { $set: { createTime } });
    return;
  }
  const db = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main' });
  await db
    .updateTable(CountLimitTableName)
    .set({ create_time: createTime })
    .where('_id', '=', id)
    .execute();
};

const findRawBackendRow = async ({
  ctx,
  id
}: {
  ctx: ContractBackendContext;
  id: string;
}): Promise<{ count: unknown; createTime: unknown } | null> => {
  if (ctx.dialect === 'mongo') {
    const boundModel = getDbRuntime().bindMongoModel<CountLimitMongoDoc, Model<CountLimitMongoDoc>>(
      countLimitMongoCollection
    );
    const doc = await boundModel.collection.findOne({ _id: new Types.ObjectId(id) });
    if (doc === null) {
      return null;
    }
    return { count: doc.count, createTime: doc.createTime };
  }
  const db = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main' });
  const rows = await sql<{ count: number | null; create_time: Date | null }>`
    SELECT \`count\`, \`create_time\` FROM \`system_count_limits\` WHERE \`_id\` = ${id}
  `.execute(db);
  const row = rows.rows[0];
  if (row === undefined) {
    return null;
  }
  return { count: row.count, createTime: row.create_time };
};

describe('CountLimitRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with DOUBLE count, MEDIUMBLOB keys, SHA-256 hashes & fg_ indexes', () => {
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `system_count_limits`');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('`count` DOUBLE NULL');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('`create_time` DATETIME(3) NULL');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('`type` MEDIUMBLOB NOT NULL');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain(
      '`type_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`type`, 256)) STORED NOT NULL'
    );
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('`key` MEDIUMBLOB NOT NULL');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain(
      '`key_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`key`, 256)) STORED NOT NULL'
    );
    expect(COUNT_LIMIT_OCEANBASE_DDL).not.toContain('VARBINARY(');
    expect(COUNT_LIMIT_OCEANBASE_DDL).not.toContain('`type_len`');
    expect(COUNT_LIMIT_OCEANBASE_DDL).not.toContain('`key_len`');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_count_limits_type_key` (`type_hash`, `key_hash`)'
    );
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('KEY `fg_count_limits_key` (`key_hash`, `_id`)');
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain(
      'KEY `fg_count_limits_create_time` (`create_time`)'
    );
    expect(COUNT_LIMIT_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles FOR UPDATE CAS, UTC_TIMESTAMP(3) window checks, and corruption Fail-Fast', async () => {
    const id = createEntityId();
    const dupId = createEntityId();
    const badRowId = createEntityId();
    const serverNow = new Date('2026-06-01T12:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('for update')) {
        if (q.parameters[0] === hashStr('notice:expired')) {
          return {
            rows: [
              {
                _id: id,
                type: Buffer.from('notice:expired', 'utf8'),
                key: Buffer.from('k1', 'utf8'),
                count: 3,
                create_time: new Date('2026-06-01T11:58:00.000Z'),
                __db_now: serverNow
              }
            ]
          };
        }
        return { rows: [] };
      }
      if (q.sql.startsWith('insert into `system_count_limits`')) {
        if (q.parameters[0] === dupId) {
          throw Object.assign(new Error("Duplicate entry 'dup' for key 'PRIMARY'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.includes('where `_id` = ?') && !q.sql.includes('for update')) {
        if (q.parameters[0] === badRowId) {
          return {
            rows: [
              {
                _id: badRowId,
                type: Buffer.from('notice:bad', 'utf8'),
                key: Buffer.from('k-bad', 'utf8'),
                count: Number.NaN,
                create_time: serverNow
              }
            ]
          };
        }
        return {
          rows: [
            {
              _id: id,
              type: Buffer.from('notice:new', 'utf8'),
              key: Buffer.from('k1', 'utf8'),
              count: 1,
              create_time: serverNow
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from `system_count_limits`')) {
        return { rows: [], numAffectedRows: 2n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(CountLimitRepoToken);

    const created = await repo.tryIncrement({
      data: {
        _id: id.toUpperCase(),
        type: 'notice:new',
        key: 'k1',
        delta: 1,
        maxCount: 3,
        ttlMs: 60_000
      }
    });
    expect(created?._id).toBe(id);
    expect(
      queries.some((q) => q.sql.includes('for update') && !q.sql.includes('skip locked'))
    ).toBe(true);

    const reset = await repo.tryIncrement({
      data: {
        type: 'notice:expired',
        key: 'k1',
        delta: 2,
        maxCount: 3,
        ttlMs: 60_000
      }
    });
    expect(reset).toEqual({
      _id: id,
      type: 'notice:expired',
      key: 'k1',
      count: 2,
      createTime: serverNow
    });

    await expect(repo.findById({ id: badRowId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    let dupErr: unknown;
    try {
      await repo.tryIncrement({
        data: {
          _id: dupId,
          type: 'notice:dup',
          key: 'k-dup',
          delta: 1,
          maxCount: 3,
          ttlMs: 60_000
        }
      });
    } catch (error) {
      dupErr = error;
    }
    expect(dupErr).toBeInstanceOf(DbUniqueConflictError);
    if (dupErr instanceof DbUniqueConflictError) {
      expect(dupErr.table).toBe(CountLimitTableName);
    }

    expect(await repo.findByTypeAndKey({ type: 'notice:raw', key: 'k1' })).toBeNull();
    const rawLookupQuery = queries.find(
      (q) =>
        q.sql.startsWith('select ') &&
        q.sql.includes('`type_hash` = ?') &&
        q.sql.includes('`key_hash` = ?') &&
        q.sql.includes('`type` = ?') &&
        q.sql.includes('`key` = ?') &&
        !q.sql.includes('for update')
    );
    expect(rawLookupQuery).toBeDefined();
    expect(rawLookupQuery?.sql).not.toContain('UTC_TIMESTAMP(3)');
    expect(rawLookupQuery?.parameters).toEqual([
      hashStr('notice:raw'),
      hashStr('k1'),
      Buffer.from('notice:raw', 'utf8'),
      Buffer.from('k1', 'utf8')
    ]);

    expect(
      await repo.findByTypeAndKey({ type: 'notice:ttl', key: 'k1', ttlMs: 30_000 })
    ).toBeNull();
    const ttlLookupQuery = queries.filter(
      (q) =>
        q.sql.startsWith('select ') &&
        q.sql.includes('`type_hash` = ?') &&
        !q.sql.includes('for update')
    )[1];
    expect(ttlLookupQuery?.sql).toContain('UTC_TIMESTAMP(3)');
    expect(ttlLookupQuery?.sql).toContain('DATE_SUB');

    expect(await repo.deleteExpiredBefore({ ttlMs: 30_000, limit: 10 })).toBe(2);
    const cleanupQuery = queries.find((q) =>
      q.sql.includes('order by `create_time` asc, `_id` asc limit ?')
    );
    expect(cleanupQuery?.sql).toContain('UTC_TIMESTAMP(3)');
    expect(cleanupQuery?.sql).not.toContain('NOW(3)');
  });
});

describe('CountLimitRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [countLimitMongoCollection],
    oceanBaseTables: [CountLimitTableName],
    oceanBaseDdls: [COUNT_LIMIT_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(CountLimitRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects foreign-dialect and wrong-datasource DbSession on line 1 before early returns', async () => {
        const foreignDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
        const foreignTx = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: { engine: `${foreignDialect}-mock` }
        });
        const wrongDsTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { engine: 'wrong-ds' }
        });
        try {
          for (const [label, tx, pattern] of [
            ['foreign', foreignTx.session, /dialect mismatch/i],
            ['wrong-ds', wrongDsTx.session, /datasource mismatch/i]
          ] as const) {
            await expect(repo.findById({ id: 'invalid-id', tx }), label).rejects.toThrow(pattern);
            await expect(repo.findByTypeAndKey({ type: '', key: '', tx }), label).rejects.toThrow(
              pattern
            );
            await expect(repo.findByKey({ key: '', tx }), label).rejects.toThrow(pattern);
            await expect(
              repo.tryIncrement({
                data: { type: 't', key: 'k', delta: 1, maxCount: 0, ttlMs: 60_000 },
                tx
              }),
              label
            ).rejects.toThrow(pattern);
            await expect(repo.deleteByKey({ key: '', tx }), label).rejects.toThrow(pattern);
            await expect(repo.deleteExpiredBefore({ limit: 0, tx }), label).rejects.toThrow(
              pattern
            );
          }
        } finally {
          foreignTx.dispose('aborted');
          wrongDsTx.dispose('aborted');
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('bounds non-tx deleteByKey to 500 rows per statement while keeping sibling keys intact', async () => {
          const obDb = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const targetKey = 'bounded-count-key-a';
          const siblingKey = 'bounded-count-key-b';
          const rows = [
            ...Array.from({ length: 550 }, (_, i) => ({
              _id: createEntityId(),
              type: Buffer.from(`type-${i}`, 'utf8'),
              key: Buffer.from(targetKey, 'utf8'),
              count: 1,
              create_time: now
            })),
            ...Array.from({ length: 3 }, (_, i) => ({
              _id: createEntityId(),
              type: Buffer.from(`type-${i}`, 'utf8'),
              key: Buffer.from(siblingKey, 'utf8'),
              count: 1,
              create_time: now
            }))
          ];
          for (let offset = 0; offset < rows.length; offset += 250) {
            await obDb
              .insertInto(CountLimitTableName)
              .values(rows.slice(offset, offset + 250))
              .execute();
          }

          const captured = await createOceanBaseExplainCapture<CountLimitDatabase>({
            executor: obDb,
            repoToken: CountLimitRepoToken
          }).captureNonTx(async () => {
            expect(await repo.deleteByKey({ key: targetKey })).toBe(550);
          });
          const deleteQueries = captured.filter((q) =>
            q.sql.startsWith(`delete from \`${CountLimitTableName}\``)
          );
          expect(deleteQueries).toHaveLength(2);
          for (const q of deleteQueries) {
            expect(q.sql).toMatch(/limit \?$/i);
            expect(q.parameters.at(-1)).toBe(500);
          }
          expect(await repo.findByKey({ key: siblingKey })).toHaveLength(3);
          expect(await repo.findByKey({ key: targetKey })).toHaveLength(0);
        }, 60_000);

        it('uses indexed EXPLAIN plans for OceanBase countLimit queries and cleanup', async () => {
          const obDb = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const rows = Array.from({ length: 120 }, (_, i) => ({
            _id: createEntityId(),
            type: Buffer.from(`type-${i % 5}`, 'utf8'),
            key: Buffer.from(`key-${i}`, 'utf8'),
            count: i + 1,
            create_time: new Date(now.getTime() - (120 - i) * 100)
          }));
          for (let i = 0; i < 480; i++) {
            rows.push({
              _id: createEntityId(),
              type: Buffer.from(`noise-type-${i % 5}`, 'utf8'),
              key: Buffer.from(`noise-key-${i}`, 'utf8'),
              count: 1,
              create_time: new Date(now.getTime() - (i % 5_900))
            });
          }
          const targetId = createEntityId();
          rows.push({
            _id: targetId,
            type: Buffer.from('target-type', 'utf8'),
            key: Buffer.from('target-key', 'utf8'),
            count: 2,
            create_time: now
          });
          await obDb.insertInto(CountLimitTableName).values(rows).execute();
          await sql.raw(`ANALYZE TABLE \`${CountLimitTableName}\``).execute(obDb);

          const { captureNonTx, captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<CountLimitDatabase>({
              executor: obDb,
              repoToken: CountLimitRepoToken
            });

          const findByIdPlans = await explainQueries(
            await captureNonTx(() => repo.findById({ id: targetId }))
          );
          expect(findByIdPlans).toHaveLength(1);
          expect(findByIdPlans[0]?.plan).toMatch(/TABLE GET\s*\|\s*system_count_limits/);
          expect(findByIdPlans[0]?.plan).toContain('range_key([system_count_limits._id])');
          expect(findByIdPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const byTypeKeyPlans = await explainQueries(
            await captureNonTx(() =>
              repo.findByTypeAndKey({
                type: 'target-type',
                key: 'target-key',
                ttlMs: 60_000
              })
            )
          );
          expect(byTypeKeyPlans).toHaveLength(1);
          expect(byTypeKeyPlans[0]?.plan).toContain('fg_count_limits_type_key');
          expect(byTypeKeyPlans[0]?.plan).toContain('system_count_limits.type_hash');
          expect(byTypeKeyPlans[0]?.plan).toContain('system_count_limits.key_hash');
          expect(byTypeKeyPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const byKeyPlans = await explainQueries(
            await captureNonTx(() => repo.findByKey({ key: 'target-key', ttlMs: 60_000 }))
          );
          expect(byKeyPlans).toHaveLength(1);
          expect(byKeyPlans[0]?.plan).toContain('fg_count_limits_key');
          expect(byKeyPlans[0]?.plan).toContain('system_count_limits.key_hash');
          expect(byKeyPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const incExistingPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              const res = await repo.tryIncrement({
                data: {
                  type: 'target-type',
                  key: 'target-key',
                  delta: 1,
                  maxCount: 10,
                  ttlMs: 60_000
                },
                tx
              });
              expect(res?.count).toBe(3);
            })
          );
          const incExistingSelect = incExistingPlans.find((p) =>
            p.sql.toLowerCase().startsWith('select ')
          );
          const incExistingUpdate = incExistingPlans.find((p) =>
            p.sql.toLowerCase().startsWith('update ')
          );
          expect(incExistingSelect?.plan).toContain('fg_count_limits_type_key');
          expect(incExistingSelect?.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(incExistingUpdate?.plan).toMatch(/TABLE GET\s*\|\s*system_count_limits/);
          expect(incExistingUpdate?.plan).toContain('range_key([system_count_limits._id])');
          expect(incExistingUpdate?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const incInsertPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              const res = await repo.tryIncrement({
                data: {
                  type: 'target-type',
                  key: 'target-insert-key',
                  delta: 1,
                  maxCount: 10,
                  ttlMs: 60_000
                },
                tx
              });
              expect(res?.count).toBe(1);
            })
          );
          const incInsertSelects = incInsertPlans.filter((p) =>
            p.sql.toLowerCase().startsWith('select ')
          );
          expect(incInsertSelects.length).toBeGreaterThanOrEqual(2);
          expect(incInsertSelects[0]?.plan).toContain('fg_count_limits_type_key');
          expect(incInsertSelects[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(incInsertSelects[1]?.plan).toMatch(/TABLE GET\s*\|\s*system_count_limits/);
          expect(incInsertSelects[1]?.plan).toContain('range_key([system_count_limits._id])');
          expect(incInsertSelects[1]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const txDelByKeyPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(await repo.deleteByKey({ key: 'target-key', tx })).toBe(1);
            })
          );
          expect(txDelByKeyPlans).toHaveLength(1);
          expect(txDelByKeyPlans[0]?.plan).toContain('fg_count_limits_key');
          expect(txDelByKeyPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const delByKeyPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(await repo.deleteByKey({ key: 'target-key' })).toBe(1);
            })
          );
          expect(delByKeyPlans).toHaveLength(1);
          expect(delByKeyPlans[0]?.plan).toContain('fg_count_limits_key');
          expect(delByKeyPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const cleanupPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.deleteExpiredBefore({
                  before: new Date(now.getTime() - 6_000),
                  limit: 10
                })
              ).toBe(10);
            })
          );
          expect(cleanupPlans).toHaveLength(1);
          expect(cleanupPlans[0]?.plan).toContain('fg_count_limits_create_time');
          expect(cleanupPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);
        });

        it('round-trips backslash, quote, emoji (2048B), >4KB, and trailing-space keys under NO_BACKSLASH_ESCAPES', async () => {
          const cases = [
            { type: "notice\\type'1", key: "team\\key'1" },
            { type: 'emoji', key: '😀'.repeat(512) },
            { type: '😀'.repeat(512), key: `large\\key'"${'k'.repeat(4_500)} ` }
          ];
          await runInTransaction(async (tx) => {
            const db = getOceanBaseExecutor<CountLimitDatabase>({ datasource: 'main', tx });
            const modeResult = await sql<{
              sqlMode: string;
            }>`SELECT @@SESSION.sql_mode AS sqlMode`.execute(db);
            const originalSqlMode = modeResult.rows[0]?.sqlMode ?? '';
            const noBackslashMode = originalSqlMode
              ? originalSqlMode.includes('NO_BACKSLASH_ESCAPES')
                ? originalSqlMode
                : `${originalSqlMode},NO_BACKSLASH_ESCAPES`
              : 'NO_BACKSLASH_ESCAPES';
            try {
              await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(db);
              for (const { type: specialType, key: specialKey } of cases) {
                const created = await repo.tryIncrement({
                  data: {
                    type: specialType,
                    key: specialKey,
                    delta: 1,
                    maxCount: 3,
                    ttlMs: 60_000
                  },
                  tx
                });
                expect(created?.type).toBe(specialType);
                expect(created?.key).toBe(specialKey);
                expect(created?.count).toBe(1);

                const incremented = await repo.tryIncrement({
                  data: {
                    type: specialType,
                    key: specialKey,
                    delta: 1,
                    maxCount: 3,
                    ttlMs: 60_000
                  },
                  tx
                });
                expect(incremented?._id).toBe(created?._id);
                expect(incremented?.count).toBe(2);

                const found = await repo.findByTypeAndKey({
                  type: specialType,
                  key: specialKey,
                  ttlMs: 60_000,
                  tx
                });
                expect(found?.type).toBe(specialType);
                expect(found?.key).toBe(specialKey);
                expect(found?.count).toBe(2);

                expect(await repo.findByKey({ key: specialKey, ttlMs: 60_000, tx })).toHaveLength(
                  1
                );
                const variantKey = specialKey.endsWith(' ')
                  ? specialKey.trimEnd()
                  : `${specialKey} `;
                expect(await repo.deleteByKey({ key: variantKey, tx })).toBe(0);
                expect(await repo.deleteByKey({ key: specialKey, tx })).toBe(1);
                expect(await repo.findByKey({ key: specialKey, tx })).toEqual([]);
              }
            } finally {
              await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(db);
            }
          });
        });
      }

      it('round-trips unbounded emoji (2048B), >4KB, backslash, and trailing-space keys identically across engines', async () => {
        const samples = [
          { type: 'emoji', key: '😀'.repeat(512) },
          { type: 'emoji-type-' + '😀'.repeat(512), key: `long\\key'"${'k'.repeat(4_500)} ` }
        ];
        for (const { type, key } of samples) {
          const created = await repo.tryIncrement({
            data: { type, key, delta: 1, maxCount: 5, ttlMs: 60_000 }
          });
          expect(created).not.toBeNull();
          expect(created?.type).toBe(type);
          expect(created?.key).toBe(key);
          expect(created?.count).toBe(1);

          const incremented = await repo.tryIncrement({
            data: { type, key, delta: 2, maxCount: 5, ttlMs: 60_000 }
          });
          expect(incremented?._id).toBe(created?._id);
          expect(incremented?.count).toBe(3);

          expect(await repo.findById({ id: created!._id })).toEqual(incremented);
          expect(await repo.findByTypeAndKey({ type, key, ttlMs: 60_000 })).toEqual(incremented);
          expect(await repo.findByKey({ key, ttlMs: 60_000 })).toEqual([incremented]);

          const spacedVariant = key.endsWith(' ') ? key.trimEnd() : `${key} `;
          expect(await repo.findByTypeAndKey({ type, key: spacedVariant })).toBeNull();
          expect(await repo.deleteByKey({ key: spacedVariant })).toBe(0);

          expect(await repo.deleteByKey({ key })).toBe(1);
          expect(await repo.findById({ id: created!._id })).toBeNull();
          expect(await repo.findByKey({ key })).toEqual([]);
        }
      });

      it('handles CRUD lookups, ID normalization, server-clock ttlMs filtering, legacy whitespace key read/delete, and strict write validation', async () => {
        const serverBefore = await getBackendServerNow(ctx);
        const idA = createEntityId();
        const idB = createEntityId();

        const createdA = await repo.tryIncrement({
          data: {
            _id: idA.toUpperCase(),
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        const serverAfter = await getBackendServerNow(ctx);
        expect(createdA).not.toBeNull();
        expect(createdA?._id).toBe(idA);
        expect(createdA?.type).toBe('notice:30PercentPoints');
        expect(createdA?.key).toBe('team-crud');
        expect(createdA?.count).toBe(1);
        expect(createdA!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverBefore.getTime() - 1_000
        );
        expect(createdA!.createTime.getTime()).toBeLessThanOrEqual(serverAfter.getTime() + 1_000);

        const createdB = await repo.tryIncrement({
          data: {
            _id: idB,
            type: 'notice:10PercentPoints',
            key: 'team-crud',
            delta: 2,
            maxCount: 5,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        expect(createdB?.count).toBe(2);

        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-other',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });

        expect(await repo.findById({ id: idA.toUpperCase() })).toEqual(createdA);
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        // 按数据库服务端时钟做 ttlMs 过滤：刚创建记录在 60s 窗口内可见；把 createTime 回拨 2 分钟后在 60s 窗口内被过滤
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            ttlMs: 60_000
          })
        ).toEqual(createdA);
        expect(await repo.findByKey({ key: 'team-crud', ttlMs: 60_000 })).toEqual([
          createdB,
          createdA
        ]);

        const staleCreateTime = new Date(serverAfter.getTime() - 120_000);
        await setBackendCreateTime({ ctx, id: idA, createTime: staleCreateTime });
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-crud',
            ttlMs: 60_000
          })
        ).toBeNull();
        expect(await repo.findByKey({ key: 'team-crud', ttlMs: 60_000 })).toEqual([createdB]);

        expect(await repo.findByTypeAndKey({ type: '', key: 'team-crud' })).toBeNull();
        expect(await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '' })).toBeNull();
        expect(await repo.findByKey({ key: '' })).toEqual([]);

        // 兼容历史旧版写入的纯空白 key（如 '   '）：按 _id / type+key / key 均可正常读出并显式清理，不报 DB_RECORD_CORRUPTED
        const legacyBlankKeyId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: CountLimitCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyBlankKeyId),
                  type: 'notice:30PercentPoints',
                  key: '   ',
                  count: 2,
                  createTime: serverAfter
                }
              }
            : {
                table: CountLimitTableName,
                row: {
                  _id: legacyBlankKeyId,
                  type: 'notice:30PercentPoints',
                  key: '   ',
                  count: 2,
                  create_time: serverAfter
                }
              }
        );
        const expectedLegacyBlankRow = {
          _id: legacyBlankKeyId,
          type: 'notice:30PercentPoints',
          key: '   ',
          count: 2,
          createTime: serverAfter
        };
        expect(await repo.findById({ id: legacyBlankKeyId })).toEqual(expectedLegacyBlankRow);
        expect(await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: '   ' })).toEqual(
          expectedLegacyBlankRow
        );
        expect(await repo.findByKey({ key: '   ' })).toEqual([expectedLegacyBlankRow]);
        expect(await repo.deleteByKey({ key: '   ' })).toBe(1);
        expect(await repo.findById({ id: legacyBlankKeyId })).toBeNull();

        // 写校验仍严格拒绝空串、纯空白 type/key、非正 delta 及非正整数 ttlMs
        await expect(
          repo.tryIncrement({
            data: {
              type: '',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: '   ',
              key: 'team-crud',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: '   ',
              delta: 1,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-crud',
              delta: 0,
              maxCount: 3,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          })
        ).rejects.toThrow();
        for (const badTtl of [0, -1_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-crud',
                delta: 1,
                maxCount: 3,
                ttlMs: badTtl
              }
            })
          ).rejects.toThrow();
        }

        // deleteByKey 忽略空串，精准删除目标 key 全部记录并保留其他 key
        expect(await repo.deleteByKey({ key: '' })).toBe(0);
        expect(await repo.deleteByKey({ key: 'team-crud' })).toBe(2);
        expect(await repo.findByKey({ key: 'team-crud' })).toEqual([]);
        expect(
          await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-other' })
        ).not.toBeNull();

        // 以 `$` 开头的 type/key 在聚合管道 upsert 写入中按字面值保存，防止 `$` 字段路径注入
        const literalRow = await repo.tryIncrement({
          data: {
            type: '$createTime',
            key: '$$NOW',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });
        expect(literalRow?.type).toBe('$createTime');
        expect(literalRow?.key).toBe('$$NOW');
        expect(await repo.findByTypeAndKey({ type: '$createTime', key: '$$NOW' })).toEqual(
          literalRow
        );
      });

      it('enforces shared MAX_UTC_TIMESTAMP_OFFSET_MS TTL boundary identically across MongoDB and OceanBase', async () => {
        const type = 'ttl-boundary-type';
        const key = 'ttl-boundary-key';
        try {
          const first = await repo.tryIncrement({
            data: { type, key, delta: 1, maxCount: 5, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
          });
          expect(first?.count).toBe(1);
          const second = await repo.tryIncrement({
            data: { type, key, delta: 1, maxCount: 5, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
          });
          expect(second?.count).toBe(2);

          expect(
            await repo.findByTypeAndKey({ type, key, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS })
          ).toMatchObject({ type, key, count: 2 });
          expect(await repo.findByKey({ key, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS })).toMatchObject([
            { type, key, count: 2 }
          ]);
          expect(
            await repo.deleteExpiredBefore({ ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS, limit: 10 })
          ).toBe(0);

          for (const invalidTtlMs of [MAX_UTC_TIMESTAMP_OFFSET_MS + 1, 1e15]) {
            await expect(
              repo.tryIncrement({
                data: { type, key, delta: 1, maxCount: 5, ttlMs: invalidTtlMs }
              })
            ).rejects.toBeInstanceOf(RangeError);
            await expect(
              repo.tryIncrement({
                data: { type, key, delta: 1, maxCount: 0, ttlMs: invalidTtlMs }
              })
            ).rejects.toBeInstanceOf(RangeError);
            await expect(
              repo.findByTypeAndKey({ type, key, ttlMs: invalidTtlMs })
            ).rejects.toBeInstanceOf(RangeError);
            await expect(
              repo.findByTypeAndKey({ type: '', key: '', ttlMs: invalidTtlMs })
            ).rejects.toBeInstanceOf(RangeError);
            await expect(repo.findByKey({ key, ttlMs: invalidTtlMs })).rejects.toBeInstanceOf(
              RangeError
            );
            await expect(repo.findByKey({ key: '', ttlMs: invalidTtlMs })).rejects.toBeInstanceOf(
              RangeError
            );
            await expect(
              repo.deleteExpiredBefore({ ttlMs: invalidTtlMs, limit: 10 })
            ).rejects.toBeInstanceOf(RangeError);
          }

          // 确认拒绝越界 TTL 后数据库内计数未被递增也未被删除
          expect(await repo.findByTypeAndKey({ type, key })).toMatchObject({
            type,
            key,
            count: 2
          });
        } finally {
          await repo.deleteByKey({ key });
        }
      });

      it('fails fast on corrupted single rows and warns & skips corrupted rows in findByKey', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const shortTtlMs = 60_000;

        const valid = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-corrupt-list',
            delta: 1,
            maxCount: 3,
            ttlMs: shortTtlMs
          }
        });
        expect(valid).not.toBeNull();

        const corruptedRows: Array<{
          type: string;
          key: string;
          mongoRaw: Record<string, unknown>;
          oceanBaseRaw?: Record<string, unknown>;
        }> = [
          {
            type: 'notice:nullDate',
            key: 'team-corrupt-list',
            mongoRaw: {
              type: 'notice:nullDate',
              key: 'team-corrupt-list',
              count: 1,
              createTime: null
            },
            oceanBaseRaw: {
              type: 'notice:nullDate',
              key: 'team-corrupt-list',
              count: 1,
              create_time: null
            }
          },
          {
            type: 'notice:emptyDate',
            key: 'team-corrupt-single',
            mongoRaw: {
              type: 'notice:emptyDate',
              key: 'team-corrupt-single',
              count: 1,
              createTime: ''
            }
          },
          {
            type: 'notice:badDate',
            key: 'team-corrupt-single',
            mongoRaw: {
              type: 'notice:badDate',
              key: 'team-corrupt-single',
              count: 1,
              createTime: 'not-a-date'
            }
          },
          {
            type: 'notice:stringIsoDate',
            key: 'team-corrupt-list',
            mongoRaw: {
              type: 'notice:stringIsoDate',
              key: 'team-corrupt-list',
              count: 1,
              createTime: serverNow.toISOString()
            }
          },
          {
            type: 'notice:badCount',
            key: 'team-corrupt-single',
            mongoRaw: {
              type: 'notice:badCount',
              key: 'team-corrupt-single',
              count: 'bad',
              createTime: serverNow
            },
            oceanBaseRaw: {
              type: 'notice:badCount',
              key: 'team-corrupt-single',
              count: null,
              create_time: serverNow
            }
          },
          {
            type: '',
            key: 'team-corrupt-empty-type',
            mongoRaw: {
              type: '',
              key: 'team-corrupt-empty-type',
              count: 1,
              createTime: serverNow
            },
            oceanBaseRaw: {
              type: '',
              key: 'team-corrupt-empty-type',
              count: 1,
              create_time: serverNow
            }
          }
        ];

        const badNullDateId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: CountLimitCollectionName,
                row: { _id: new Types.ObjectId(badNullDateId), ...corruptedRows[0].mongoRaw }
              }
            : {
                table: CountLimitTableName,
                row: { _id: badNullDateId, ...corruptedRows[0].oceanBaseRaw }
              }
        );

        // findByKey Warn & Skip：保留有效记录，跳过坏行
        const listResult = await repo.findByKey({ key: 'team-corrupt-list' });
        expect(listResult).toEqual([valid]);

        // 单行读与 tryIncrement 均走 Fail-Fast 抛 DbRecordCorruptedError
        await expect(repo.findById({ id: badNullDateId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findByTypeAndKey({ type: 'notice:nullDate', key: 'team-corrupt-list' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:nullDate',
              key: 'team-corrupt-list',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        for (const item of corruptedRows.slice(1)) {
          if (ctx.dialect === 'oceanbase' && item.oceanBaseRaw === undefined) {
            continue;
          }
          const badId = createEntityId();
          await ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: CountLimitCollectionName,
                  row: { _id: new Types.ObjectId(badId), ...item.mongoRaw }
                }
              : {
                  table: CountLimitTableName,
                  row: { _id: badId, ...item.oceanBaseRaw }
                }
          );

          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
          if (item.type.length > 0) {
            await expect(
              repo.findByTypeAndKey({ type: item.type, key: item.key })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.findByTypeAndKey({
                type: item.type,
                key: item.key,
                ttlMs: shortTtlMs
              })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.tryIncrement({
                data: {
                  type: item.type,
                  key: item.key,
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                }
              })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              runInTransaction((tx) =>
                repo.tryIncrement({
                  data: {
                    type: item.type,
                    key: item.key,
                    delta: 1,
                    maxCount: 3,
                    ttlMs: shortTtlMs
                  },
                  tx
                })
              )
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }
        }

        // ISO 字符串 createTime 在 findByKey（无论是否带 ttlMs）均被统一跳过，避免列表与单条口径相反
        expect(
          await repo.findByKey({
            key: 'team-corrupt-list',
            ttlMs: shortTtlMs
          })
        ).toEqual([valid]);

        // 已过期（超过 shortTtlMs 但仍在 TTL 内）且 count 损坏的记录不得被重置覆写
        const expiredCorruptTime = new Date(serverNow.getTime() - shortTtlMs - 10_000);
        const expiredBadCountId = createEntityId();
        const expectedBadCountValue = ctx.dialect === 'mongo' ? 'bad' : null;
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: CountLimitCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredBadCountId),
                  type: 'notice:expiredBadCount',
                  key: 'team-corrupt-expired',
                  count: expectedBadCountValue,
                  createTime: expiredCorruptTime
                }
              }
            : {
                table: CountLimitTableName,
                row: {
                  _id: expiredBadCountId,
                  type: 'notice:expiredBadCount',
                  key: 'team-corrupt-expired',
                  count: expectedBadCountValue,
                  create_time: expiredCorruptTime
                }
              }
        );

        await expect(
          repo.tryIncrement({
            data: {
              type: 'notice:expiredBadCount',
              key: 'team-corrupt-expired',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:expiredBadCount',
                key: 'team-corrupt-expired',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              },
              tx
            })
          )
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const preservedBadRow = await findRawBackendRow({ ctx, id: expiredBadCountId });
        expect(preservedBadRow?.count).toBe(expectedBadCountValue);
        expect(preservedBadRow?.createTime).toEqual(expiredCorruptTime);

        if (ctx.dialect === 'mongo') {
          // Mongo 数组形态与非有限数值损坏记录（过期/活跃）在非事务与事务 tryIncrement 下均不得被原子重置或递增
          const boundModel = getDbRuntime().bindMongoModel<
            CountLimitMongoDoc,
            Model<CountLimitMongoDoc>
          >(countLimitMongoCollection);
          const corruptWriteProtectionCases: Array<{
            label: string;
            type: string;
            key: string;
            count: unknown;
            createTime: unknown;
          }> = [
            {
              label: 'expired array count [1]',
              type: 'notice:expiredArrayCount',
              key: 'team-corrupt-array-1',
              count: [1],
              createTime: expiredCorruptTime
            },
            {
              label: 'expired array createTime [expiredDate]',
              type: 'notice:expiredArrayDate',
              key: 'team-corrupt-array-2',
              count: 1,
              createTime: [expiredCorruptTime]
            },
            {
              label: 'active array createTime [serverNow]',
              type: 'notice:activeArrayDate',
              key: 'team-corrupt-array-3',
              count: 1,
              createTime: [serverNow]
            },
            {
              label: 'active array count [1]',
              type: 'notice:activeArrayCount',
              key: 'team-corrupt-array-4',
              count: [1],
              createTime: serverNow
            },
            {
              label: 'expired NaN count',
              type: 'notice:expiredNanCount',
              key: 'team-corrupt-nan',
              count: Number.NaN,
              createTime: expiredCorruptTime
            },
            {
              label: 'active Infinity count',
              type: 'notice:activeInfCount',
              key: 'team-corrupt-inf',
              count: Number.POSITIVE_INFINITY,
              createTime: serverNow
            }
          ];

          for (const testCase of corruptWriteProtectionCases) {
            const rowId = createEntityId();
            await ctx.insertRawRow({
              table: CountLimitCollectionName,
              row: {
                _id: new Types.ObjectId(rowId),
                type: testCase.type,
                key: testCase.key,
                count: testCase.count,
                createTime: testCase.createTime
              }
            });

            await expect(repo.findById({ id: rowId }), testCase.label).rejects.toBeInstanceOf(
              DbRecordCorruptedError
            );
            await expect(
              repo.findByTypeAndKey({ type: testCase.type, key: testCase.key }),
              testCase.label
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              repo.tryIncrement({
                data: {
                  type: testCase.type,
                  key: testCase.key,
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                }
              }),
              `${testCase.label} (non-tx)`
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
            await expect(
              runInTransaction((tx) =>
                repo.tryIncrement({
                  data: {
                    type: testCase.type,
                    key: testCase.key,
                    delta: 1,
                    maxCount: 3,
                    ttlMs: shortTtlMs
                  },
                  tx
                })
              ),
              `${testCase.label} (tx)`
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);

            const rawPreserved = await boundModel.collection.findOne({
              _id: new Types.ObjectId(rowId)
            });
            expect(rawPreserved, testCase.label).not.toBeNull();
            if (typeof testCase.count === 'number' && Number.isNaN(testCase.count)) {
              expect(Number.isNaN(rawPreserved?.count), testCase.label).toBe(true);
            } else {
              expect(rawPreserved?.count, testCase.label).toEqual(testCase.count);
            }
            expect(rawPreserved?.createTime, testCase.label).toEqual(testCase.createTime);
          }
        }
      });

      it('enforces maxCount rejection and server-clock $$NOW sliding-window reset while preserving _id', async () => {
        const windowTtlMs = 30 * 60 * 1000;
        const originalId = createEntityId();

        // maxCount <= 0 直接返回 null 且不落库
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-zero-max',
              delta: 1,
              maxCount: 0,
              ttlMs: windowTtlMs
            }
          })
        ).toBeNull();
        expect(await repo.findByKey({ key: 'team-zero-max' })).toEqual([]);

        // 在同一窗口内依次递增至上限 3（保留初始 createTime）
        const first = await repo.tryIncrement({
          data: {
            _id: originalId,
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(first?._id).toBe(originalId);
        expect(first?.count).toBe(1);
        const initialCreateTime = first!.createTime;

        const second = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(second).toEqual({
          _id: originalId,
          type: 'notice:30PercentPoints',
          key: 'team-window',
          count: 2,
          createTime: initialCreateTime
        });

        const third = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 1,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        expect(third?.count).toBe(3);

        // 模拟距数据库服务端窗口到期仍剩 10 分钟（createTime = serverNow - (ttlMs - 10min)）：
        // 即使不同应用实例宿主机时钟快 20 分钟，服务端时钟判定仍未过期，必须统一拒绝。
        const serverNowBefore = await getBackendServerNow(ctx);
        await setBackendCreateTime({
          ctx,
          id: originalId,
          createTime: new Date(serverNowBefore.getTime() - windowTtlMs + 10 * 60_000)
        });
        expect(
          await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-window',
              delta: 1,
              maxCount: 3,
              ttlMs: windowTtlMs
            }
          })
        ).toBeNull();

        // 超过数据库服务端窗口（createTime = serverNow - ttlMs - 1_000）：原地重置为 delta=2、刷新 createTime 并保留原 _id
        const serverNowReset = await getBackendServerNow(ctx);
        await setBackendCreateTime({
          ctx,
          id: originalId,
          createTime: new Date(serverNowReset.getTime() - windowTtlMs - 1_000)
        });
        const resetResult = await repo.tryIncrement({
          data: {
            _id: createEntityId(),
            type: 'notice:30PercentPoints',
            key: 'team-window',
            delta: 2,
            maxCount: 3,
            ttlMs: windowTtlMs
          }
        });
        const serverNowAfter = await getBackendServerNow(ctx);
        expect(resetResult?._id).toBe(originalId);
        expect(resetResult?.count).toBe(2);
        expect(resetResult!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverNowReset.getTime() - 1_000
        );
        expect(resetResult!.createTime.getTime()).toBeLessThanOrEqual(
          serverNowAfter.getTime() + 1_000
        );
        expect(await repo.findById({ id: originalId })).toEqual(resetResult);
      });

      it('enforces exact maxCount under 6-way concurrent tryIncrement contention on empty and expired slots', async () => {
        const shortTtlMs = 60_000;

        // 1. 空槽 6 路并发竞争 maxCount=3：恰好 3 路成功（1,2,3），3 路返回 null
        const emptySlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-race-empty',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              }
            })
          )
        );
        const emptyWinners = emptySlotResults.filter((item) => item !== null);
        expect(emptyWinners).toHaveLength(3);
        expect(emptySlotResults.filter((item) => item === null)).toHaveLength(3);
        expect(emptyWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(
          (await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'team-race-empty' }))
            ?.count
        ).toBe(3);

        // 2. 已过期且原 count >= maxCount 的槽位 6 路并发竞争：恰好 3 路成功且全员保留原 _id
        const serverNow = await getBackendServerNow(ctx);
        const staleId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: CountLimitCollectionName,
                row: {
                  _id: new Types.ObjectId(staleId),
                  type: 'notice:30PercentPoints',
                  key: 'team-race-expired',
                  count: 3,
                  createTime: new Date(serverNow.getTime() - shortTtlMs - 5_000)
                }
              }
            : {
                table: CountLimitTableName,
                row: {
                  _id: staleId,
                  type: 'notice:30PercentPoints',
                  key: 'team-race-expired',
                  count: 3,
                  create_time: new Date(serverNow.getTime() - shortTtlMs - 5_000)
                }
              }
        );

        const expiredSlotResults = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.tryIncrement({
              data: {
                _id: createEntityId(),
                type: 'notice:30PercentPoints',
                key: 'team-race-expired',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              }
            })
          )
        );
        const serverAfter = await getBackendServerNow(ctx);
        const expiredWinners = expiredSlotResults.filter((item) => item !== null);
        expect(expiredWinners).toHaveLength(3);
        expect(expiredSlotResults.filter((item) => item === null)).toHaveLength(3);
        expect(expiredWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        expect(new Set(expiredWinners.map((item) => item._id))).toEqual(new Set([staleId]));
        const finalStale = await repo.findById({ id: staleId });
        expect(finalStale?.count).toBe(3);
        expect(finalStale!.createTime.getTime()).toBeGreaterThanOrEqual(
          serverNow.getTime() - 1_000
        );
        expect(finalStale!.createTime.getTime()).toBeLessThanOrEqual(serverAfter.getTime() + 1_000);
      });

      it('surfaces duplicate _id conflict as DbUniqueConflictError outside and inside transactions', async () => {
        const duplicatedId = createEntityId();

        await repo.tryIncrement({
          data: {
            _id: duplicatedId,
            type: 'notice:30PercentPoints',
            key: 'team-dup-owner',
            delta: 1,
            maxCount: 3,
            ttlMs: COUNT_LIMIT_TTL_MS
          }
        });

        let nonTxError: unknown;
        try {
          await repo.tryIncrement({
            data: {
              _id: duplicatedId,
              type: 'notice:10PercentPoints',
              key: 'team-dup-non-tx',
              delta: 1,
              maxCount: 5,
              ttlMs: COUNT_LIMIT_TTL_MS
            }
          });
        } catch (error) {
          nonTxError = error;
        }
        expect(nonTxError).toBeInstanceOf(DbUniqueConflictError);
        if (nonTxError instanceof DbUniqueConflictError) {
          expect(nonTxError.code).toBe('DB_UNIQUE_CONFLICT');
          expect(nonTxError.table).toBe(CountLimitCollectionName);
        }

        let txError: unknown;
        try {
          await runInTransaction(async (tx) =>
            repo.tryIncrement({
              data: {
                _id: duplicatedId,
                type: 'notice:LackOfPoints',
                key: 'team-dup-in-tx',
                delta: 1,
                maxCount: 5,
                ttlMs: COUNT_LIMIT_TTL_MS
              },
              tx
            })
          );
        } catch (error) {
          txError = error;
        }
        expect(txError).toBeInstanceOf(DbUniqueConflictError);
        if (txError instanceof DbUniqueConflictError) {
          expect(txError.table).toBe(CountLimitCollectionName);
        }
      });

      it('supports tx commit/afterCommit/rollback, active-limit non-poisoning, and concurrent tx retry', async () => {
        const shortTtlMs = 60_000;
        const events: string[] = [];

        // 1. 事务提交与有序 afterCommit
        const committed = await runInTransaction(async (tx) => {
          const row = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-tx-ok',
              delta: 3,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`first:${row?._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${row?.count}`);
          });
          return row;
        });
        expect(committed?.count).toBe(3);
        expect(events).toEqual([`first:${committed?._id}`, 'second:3']);

        // 2. 活跃上限已满不触发 E11000 中毒外层事务：同事务后续写操作与 afterCommit 正常提交
        const followUpEvents: string[] = [];
        const txContendedResult = await runInTransaction(async (tx) => {
          const rejected = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-tx-ok',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx
          });
          const followUp = await repo.tryIncrement({
            data: {
              type: 'notice:10PercentPoints',
              key: 'team-tx-ok',
              delta: 1,
              maxCount: 5,
              ttlMs: shortTtlMs
            },
            tx
          });
          tx.afterCommit(() => {
            followUpEvents.push(`followup:${followUp?.count}`);
          });
          return { rejected, followUp };
        });
        expect(txContendedResult.rejected).toBeNull();
        expect(txContendedResult.followUp?.count).toBe(1);
        expect(followUpEvents).toEqual(['followup:1']);

        // 3. 事务异常回滚：同时回滚新建记录、活跃递增与过期重置，且不触发 afterCommit
        const serverNow = await getBackendServerNow(ctx);
        const staleTargetId = createEntityId();
        const staleStart = new Date(serverNow.getTime() - shortTtlMs - 5_000);
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: CountLimitCollectionName,
                row: {
                  _id: new Types.ObjectId(staleTargetId),
                  type: 'notice:LackOfPoints',
                  key: 'team-tx-rollback',
                  count: 2,
                  createTime: staleStart
                }
              }
            : {
                table: CountLimitTableName,
                row: {
                  _id: staleTargetId,
                  type: 'notice:LackOfPoints',
                  key: 'team-tx-rollback',
                  count: 2,
                  create_time: staleStart
                }
              }
        );
        const staleTarget = await repo.findById({ id: staleTargetId });
        const abortedHook = vi.fn();

        await expect(
          runInTransaction(async (tx) => {
            await repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 3,
                ttlMs: shortTtlMs
              },
              tx
            });
            await repo.tryIncrement({
              data: {
                type: 'notice:LackOfPoints',
                key: 'team-tx-rollback',
                delta: 1,
                maxCount: 5,
                ttlMs: shortTtlMs
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx abort');
          })
        ).rejects.toThrow('simulated tx abort');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:30PercentPoints',
            key: 'team-tx-rollback'
          })
        ).toBeNull();
        expect(
          await repo.findByTypeAndKey({
            type: 'notice:LackOfPoints',
            key: 'team-tx-rollback'
          })
        ).toEqual(staleTarget);

        // 4. 并发事务竞争同一空槽（maxCount=2）：通过 DbTransactionConflictError 自动重试收敛，2 路递增（1,2）且第 3 路返回 null
        const raceResults = await Promise.all(
          Array.from({ length: 3 }, () =>
            runInTransaction((tx) =>
              repo.tryIncrement({
                data: {
                  type: 'notice:30PercentPoints',
                  key: 'team-tx-race',
                  delta: 1,
                  maxCount: 2,
                  ttlMs: shortTtlMs
                },
                tx
              })
            )
          )
        );
        const raceWinners = raceResults.filter((item) => item !== null);
        expect(raceWinners).toHaveLength(2);
        expect(raceResults.filter((item) => item === null)).toHaveLength(1);
        expect(raceWinners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2]);

        // 5. 事务跨过期边界回归：在同一数据库服务端时钟下决定重置或递增，
        //    count=1 < maxCount=3 的记录无论在窗口内还是刚跨过到期截止，事务内都绝不能误判超限返回 null。
        const boundaryKey = 'team-tx-expiry-boundary';
        const boundaryTtlMs = 200;
        const seeded = await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: boundaryKey,
            delta: 1,
            maxCount: 3,
            ttlMs: boundaryTtlMs
          }
        });
        expect(seeded?.count).toBe(1);

        // 等待数据库服务端时钟跨过 200ms 过期截止，验证事务内重置为 delta=1（保留 _id）
        await new Promise((resolve) => setTimeout(resolve, boundaryTtlMs + 50));
        const mongoModel =
          ctx.dialect === 'mongo'
            ? getDbRuntime().bindMongoModel<CountLimitMongoDoc, Model<CountLimitMongoDoc>>(
                countLimitMongoCollection
              )
            : undefined;
        const findOneAndUpdateSpy =
          mongoModel !== undefined ? vi.spyOn(mongoModel, 'findOneAndUpdate') : undefined;
        try {
          const txBoundaryReset = await runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: boundaryKey,
                delta: 1,
                maxCount: 3,
                ttlMs: boundaryTtlMs
              },
              tx
            })
          );
          if (findOneAndUpdateSpy !== undefined) {
            expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          }
          expect(txBoundaryReset).not.toBeNull();
          expect(txBoundaryReset?._id).toBe(seeded?._id);
          expect(txBoundaryReset?.count).toBe(1);
          expect(txBoundaryReset!.createTime.getTime()).toBeGreaterThan(
            seeded!.createTime.getTime()
          );

          // 活跃期内事务递增保留重置后的 createTime
          findOneAndUpdateSpy?.mockClear();
          const txActiveIncrement = await runInTransaction((tx) =>
            repo.tryIncrement({
              data: {
                type: 'notice:30PercentPoints',
                key: boundaryKey,
                delta: 1,
                maxCount: 3,
                ttlMs: 60_000
              },
              tx
            })
          );
          if (findOneAndUpdateSpy !== undefined) {
            expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
          }
          expect(txActiveIncrement).toEqual({
            _id: seeded?._id,
            type: 'notice:30PercentPoints',
            key: boundaryKey,
            count: 2,
            createTime: txBoundaryReset!.createTime
          });
        } finally {
          findOneAndUpdateSpy?.mockRestore();
        }
      });

      it('retries ordinary non-transactional ClientSessions accurately under mid-flight first-write race', async () => {
        if (ctx.dialect !== 'mongo') {
          return;
        }
        const serverNow = await getCurrentMongoServerTime(countLimitMongoCollection);
        const shortTtlMs = 60_000;

        const boundModel = getDbRuntime().bindMongoModel<
          CountLimitMongoDoc,
          Model<CountLimitMongoDoc>
        >(countLimitMongoCollection);
        const client = boundModel.db.getClient();

        // 1. 确定性竞态：普通非事务 ClientSession 在 tryResetOrIncrementExisting 未命中后、findExistingRaw 前被并发首写 count=1（maxCount=3），
        //    必须重试并成功递增至 count=2，绝不能误判超限返回 null。
        const originalFindOne = boundModel.findOne.bind(boundModel);
        let injectedFirstWrite = false;
        const findOneSpy = vi.spyOn(boundModel, 'findOne').mockImplementation((...args) => {
          const query = originalFindOne(...args);
          if (!injectedFirstWrite && isRecord(args[0]) && args[0].key === 'team-ordinary-race') {
            injectedFirstWrite = true;
            const originalLean = query.lean.bind(query);
            query.lean = (async (...leanArgs: Parameters<typeof query.lean>) => {
              await boundModel.create({
                type: 'notice:30PercentPoints',
                key: 'team-ordinary-race',
                count: 1,
                createTime: serverNow
              });
              return originalLean(...leanArgs);
            }) as typeof query.lean;
          }
          return query;
        });

        const ordinarySession = await client.startSession();
        try {
          expect(ordinarySession.inTransaction()).toBe(false);
          const ordinaryTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: ordinarySession
          }).session;

          const incremented = await repo.tryIncrement({
            data: {
              type: 'notice:30PercentPoints',
              key: 'team-ordinary-race',
              delta: 1,
              maxCount: 3,
              ttlMs: shortTtlMs
            },
            tx: ordinaryTx
          });
          expect(injectedFirstWrite).toBe(true);
          expect(incremented?.count).toBe(2);
        } finally {
          findOneSpy.mockRestore();
          await ordinarySession.endSession();
        }

        // 2. 6 个并发普通 ClientSession 竞争同一空槽（maxCount=3）：3 个获 1,2,3、3 个返回 null、0 DbTransactionConflictError
        const concurrentSessions = await Promise.all(
          Array.from({ length: 6 }, () => client.startSession())
        );
        try {
          const raceResults = await Promise.all(
            concurrentSessions.map((session) => {
              const tx = createManagedDbSession({
                dialect: 'mongo',
                datasource: 'main',
                nativeTx: session
              }).session;
              return repo.tryIncrement({
                data: {
                  type: 'notice:30PercentPoints',
                  key: 'team-ordinary-concurrent-race',
                  delta: 1,
                  maxCount: 3,
                  ttlMs: shortTtlMs
                },
                tx
              });
            })
          );
          const winners = raceResults.filter((item) => item !== null);
          expect(winners).toHaveLength(3);
          expect(raceResults.filter((item) => item === null)).toHaveLength(3);
          expect(winners.map((item) => item.count).sort((a, b) => a - b)).toEqual([1, 2, 3]);
        } finally {
          await Promise.all(concurrentSessions.map((session) => session.endSession()));
        }
      });

      it('enforces NO-PAD trailing-space distinction for type and key coexistence, tryIncrement, deletes, and findByKey ordering', async () => {
        const created = await repo.tryIncrement({
          data: { type: 'login', key: 'user-space', delta: 1, maxCount: 5, ttlMs: 60_000 }
        });
        expect(created?.count).toBe(1);
        expect(await repo.findByTypeAndKey({ type: 'login ', key: 'user-space' })).toBeNull();
        expect(await repo.findByTypeAndKey({ type: 'login', key: 'user-space ' })).toBeNull();
        expect(await repo.findByKey({ key: 'user-space ' })).toEqual([]);
        expect(await repo.deleteByKey({ key: 'user-space ' })).toBe(0);

        // type 与 key 任一分量尾空格不同均须独立建行并各自递增，不触发唯一键碰撞或互相污染
        const spacedType = await repo.tryIncrement({
          data: { type: 'login ', key: 'user-space', delta: 1, maxCount: 5, ttlMs: 60_000 }
        });
        const spacedKey = await repo.tryIncrement({
          data: { type: 'login', key: 'user-space ', delta: 1, maxCount: 5, ttlMs: 60_000 }
        });
        const bothSpaced = await repo.tryIncrement({
          data: { type: 'login ', key: 'user-space ', delta: 1, maxCount: 5, ttlMs: 60_000 }
        });
        expect(spacedType?._id).not.toBe(created?._id);
        expect(spacedKey?._id).not.toBe(created?._id);
        expect(bothSpaced?._id).not.toBe(spacedType?._id);
        expect(bothSpaced?._id).not.toBe(spacedKey?._id);

        const spacedKeyAgain = await repo.tryIncrement({
          data: { type: 'login', key: 'user-space ', delta: 2, maxCount: 5, ttlMs: 60_000 }
        });
        expect(spacedKeyAgain?._id).toBe(spacedKey?._id);
        expect(spacedKeyAgain?.count).toBe(3);
        expect((await repo.findByTypeAndKey({ type: 'login', key: 'user-space' }))?.count).toBe(1);
        expect((await repo.findByTypeAndKey({ type: 'login ', key: 'user-space' }))?.count).toBe(1);
        expect((await repo.findByTypeAndKey({ type: 'login ', key: 'user-space ' }))?.count).toBe(
          1
        );

        // findByKey 同前缀含尾空格与控制字符时，双引擎均按 UTF-8 字节序升序排列
        const sortKey = 'sort-prefix-key';
        for (const type of ['a!', 'a  ', 'a\t', 'a ', 'a\x01', 'a']) {
          const row = await repo.tryIncrement({
            data: { type, key: sortKey, delta: 1, maxCount: 5, ttlMs: 60_000 }
          });
          expect(row).not.toBeNull();
        }
        const sortedRows = await repo.findByKey({ key: sortKey });
        expect(sortedRows.map((row) => row.type)).toEqual(['a', 'a\x01', 'a\t', 'a ', 'a  ', 'a!']);

        expect(await repo.deleteByKey({ key: 'user-space ' })).toBe(2);
        expect(await repo.deleteByKey({ key: 'user-space' })).toBe(2);
        expect(await repo.deleteByKey({ key: sortKey })).toBe(6);
      });
    });
  }
});

describe('CountLimitRepository MongoDB indexes, query plans, bounded cleanup & hybrid mode', () => {
  it('preserves legacy indexes, hits IXSCAN without SORT, and enforces bounded deleteExpiredBefore with secondary guard', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: countLimitMongoCollection,
        legacyIndexes: [
          { key: { type: 1, key: 1 }, options: { unique: true } },
          { key: { createTime: 1 }, options: { expireAfterSeconds: 60 * 60 * 24 * 30 } }
        ],
        expectedCreatedIndexNames: ['fg_count_limit_key_type']
      });
      expect(syncReport.created).toEqual([
        { collection: CountLimitCollectionName, indexName: 'fg_count_limit_key_type' }
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'createTime_1',
        'type_1_key_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [countLimitMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(CountLimitCollectionName);
      const typeKeyIdx = liveIndexes.find((idx) => idx.name === 'type_1_key_1');
      const ttlIdx = liveIndexes.find((idx) => idx.name === 'createTime_1');
      const keyTypeIdx = liveIndexes.find((idx) => idx.name === 'fg_count_limit_key_type');

      expect(typeKeyIdx?.key).toEqual({ type: 1, key: 1 });
      expect(typeKeyIdx?.unique).toBe(true);
      expect(ttlIdx?.key).toEqual({ createTime: 1 });
      expect(ttlIdx?.expireAfterSeconds).toBe(60 * 60 * 24 * 30);
      expect(keyTypeIdx?.key).toEqual({ key: 1, type: 1, _id: 1 });

      const repo = injectRepo(CountLimitRepoToken);
      const logicalBase = createLogicalBaseTime();
      const cutoff = new Date(logicalBase.getTime() + 10 * 60 * 1000);
      const totalExpired = DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT + 2;

      await collection.insertMany([
        ...Array.from({ length: totalExpired - 1 }, (_, index) => ({
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: `expired-key-${index}`,
          count: 1,
          createTime: new Date(cutoff.getTime() - 5 * 60 * 1000 + index)
        })),
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'expired-key-boundary',
          count: 3,
          createTime: cutoff
        },
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'active-key-keep',
          count: 1,
          createTime: new Date(cutoff.getTime() + 1)
        }
      ]);

      // 1. 验证 findByTypeAndKey 与 tryResetOrIncrementExisting 真实查询均走 type_1_key_1 唯一索引且零 SORT/COLLSCAN、单键单文档
      const lookupExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ type: 'notice:30PercentPoints', key: 'expired-key-0' })
          .explain('executionStats')
      );
      const lookupStages = collectMongoWinningPlanStages(lookupExplain);
      expect(lookupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(lookupStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        lookupStages.some((stage) => isMongoIndexScanStage(stage, 'type_1_key_1')),
        `Unexpected winningPlan: ${JSON.stringify(lookupExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(lookupExplain.executionStats.nReturned).toBe(1);
      expect(lookupExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(lookupExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      const atomicUpdateExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({
            type: 'notice:30PercentPoints',
            key: 'expired-key-0',
            $expr: {
              $and: [
                { $eq: [{ $type: '$type' }, 'string'] },
                { $eq: [{ $type: '$key' }, 'string'] },
                { $eq: [{ $type: '$createTime' }, 'date'] },
                { $in: [{ $type: '$count' }, ['double', 'int', 'long']] },
                { $gte: ['$count', -Number.MAX_VALUE] },
                { $lte: ['$count', Number.MAX_VALUE] },
                {
                  $or: [
                    { $lte: ['$createTime', { $subtract: ['$$NOW', COUNT_LIMIT_TTL_MS] }] },
                    { $lt: ['$count', 3] }
                  ]
                }
              ]
            }
          })
          .explain('executionStats')
      );
      const atomicUpdateStages = collectMongoWinningPlanStages(atomicUpdateExplain);
      expect(atomicUpdateStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(atomicUpdateStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        atomicUpdateStages.some((stage) => isMongoIndexScanStage(stage, 'type_1_key_1')),
        `Unexpected atomicUpdate winningPlan: ${JSON.stringify(atomicUpdateExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(atomicUpdateExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(atomicUpdateExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 2. 验证 findByKey 走 fg_count_limit_key_type（零 COLLSCAN / SORT）且 deleteExpiredBefore 读批走 createTime_1 索引排序
      const byKeyExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ key: 'expired-key-0' })
          .sort({ type: 1, _id: 1 })
          .explain('executionStats')
      );
      const byKeyStages = collectMongoWinningPlanStages(byKeyExplain);
      expect(byKeyStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(byKeyStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        byKeyStages.some((stage) => isMongoIndexScanStage(stage, 'fg_count_limit_key_type'))
      ).toBe(true);

      const cleanupExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ createTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ createTime: 1 })
          .limit(DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectMongoWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(cleanupStages.some((stage) => isMongoIndexScanStage(stage, 'createTime_1'))).toBe(
        true
      );

      // 3. 边界与有界默认分批清理（忽略非正/非整数 limit，缺省分批 500 -> 2 -> 0）
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -1 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1.5 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: Number.NaN })).toBe(0);

      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_COUNT_LIMIT_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await collection.countDocuments({})).toBe(1);
      expect(
        await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'expired-key-boundary' })
      ).toBeNull();
      expect(
        await repo.findByTypeAndKey({ type: 'notice:30PercentPoints', key: 'active-key-keep' })
      ).not.toBeNull();

      // 4. 二次守卫验证：在读批与 deleteMany 间隙被 tryIncrement 原地重置续期的记录不得遭误删
      await harness.clearAll();
      const serverNow = await getMongoServerTime(harness.client);
      const shortTtlMs = 60_000;
      const staleCreateTime = new Date(serverNow.getTime() - shortTtlMs - 10_000);
      await collection.insertMany([
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'race-renewed-key',
          count: 1,
          createTime: staleCreateTime
        },
        {
          _id: new Types.ObjectId(),
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key',
          count: 1,
          createTime: staleCreateTime
        }
      ]);

      const model = harness.getModel(countLimitMongoCollection);
      const originalDeleteMany = model.deleteMany.bind(model);
      const deleteSpy = vi.spyOn(model, 'deleteMany').mockImplementationOnce((async (
        ...args: Parameters<typeof model.deleteMany>
      ) => {
        // 模拟在 find 选中待删 _id 列表之后、deleteMany 执行之前，其中一个 key 被并发重置续期（createTime 刷新为 $$NOW）
        await repo.tryIncrement({
          data: {
            type: 'notice:30PercentPoints',
            key: 'race-renewed-key',
            delta: 1,
            maxCount: 3,
            ttlMs: shortTtlMs
          }
        });
        return originalDeleteMany(...args);
      }) as typeof model.deleteMany);

      try {
        expect(await repo.deleteExpiredBefore({ ttlMs: shortTtlMs })).toBe(1);
      } finally {
        deleteSpy.mockRestore();
      }

      expect(
        await repo.findByTypeAndKey({
          type: 'notice:30PercentPoints',
          key: 'race-still-expired-key'
        })
      ).toBeNull();
      const renewedDoc = await repo.findByTypeAndKey({
        type: 'notice:30PercentPoints',
        key: 'race-renewed-key'
      });
      expect(renewedDoc?.count).toBe(1);
      expect(renewedDoc!.createTime.getTime()).toBeGreaterThan(staleCreateTime.getTime());
    } finally {
      await harness.close();
    }
  });
});
