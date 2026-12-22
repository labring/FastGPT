import { sql, type CompiledQuery } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbBoundedDeleteBudgetError,
  DbError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  getOceanBaseExecutor,
  isOceanBaseUniqueConflictOnKey,
  utcTimestampOffsetExpr
} from '@fastgpt/dal/db/oceanbase/base';
import { MAX_UTC_TIMESTAMP_OFFSET_MS } from '@fastgpt/dal/db/parse';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { TmpDataReadSchema } from '@fastgpt/dal/db/repos/tmpData/repo.type';
import {
  TmpDataCollectionName,
  tmpDataMongoCollection,
  type TmpDataMongoDoc
} from '../../../../db/repos/tmpData/mongo/schema';
import {
  RESOURCE_PERMISSION_OCEANBASE_DDL,
  ResourcePermissionTableName
} from '../../../../db/repos/resourcePermission/oceanbase/table';
import {
  TMP_DATA_OCEANBASE_DDL,
  TmpDataTableName,
  type TmpDataDatabase
} from '../../../../db/repos/tmpData/oceanbase/table';

const getBackendServerNow = async (ctx: ContractBackendContext): Promise<Date> => {
  if (ctx.dialect === 'mongo') {
    return getCurrentMongoServerTime(tmpDataMongoCollection);
  }
  const db = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
  const res = await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(db);
  return res.rows[0].now;
};

describe('TmpDataRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL without redundant team_id/tmb_id columns & fg_ indexes', () => {
    expect(TMP_DATA_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `tmp_datas`');
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('`team_id`');
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('`tmb_id`');
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('fg_tmp_datas_team_id');
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('fg_tmp_datas_tmb_id');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('`data` JSON NULL');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('`expire_at` DATETIME(3) NULL');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('`data_id` MEDIUMBLOB NOT NULL');
    expect(TMP_DATA_OCEANBASE_DDL).toContain(
      '`data_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`data_id`, 256)) STORED NOT NULL'
    );
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('VARBINARY(');
    expect(TMP_DATA_OCEANBASE_DDL).not.toContain('`data_id_len`');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('UNIQUE KEY `fg_tmp_datas_data_id` (`data_id_hash`)');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('KEY `fg_tmp_datas_data_id_prefix` (`data_id`(191))');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('KEY `fg_tmp_datas_expire_at` (`expire_at`)');
    expect(TMP_DATA_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles UTC_TIMESTAMP(3), JSON text dual-state, list validation, FOR UPDATE CAS & ESCAPE ! LIKE', async () => {
    const id = createEntityId();
    const serverNow = new Date('2026-06-01T12:00:00.000Z');
    const expireAt = new Date('2026-06-01T12:05:00.000Z');
    let nextUpdateAffectedRows = 1n;

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('`data_id_hash` = ?') && q.sql.includes('for update')) {
        const paramKey = Buffer.isBuffer(q.parameters[1])
          ? q.parameters[1].toString('utf8')
          : q.parameters[1];
        if (paramKey === 'attempt:key' || paramKey === 'attempt:expired-race') {
          return {
            rows: [
              {
                _id: id,
                data_id: Buffer.from(paramKey, 'utf8'),
                data: JSON.stringify({ targetX: 42, attempts: 1 }),
                data_is_null: 0,
                expire_at: expireAt,
                __db_now: serverNow
              }
            ]
          };
        }
        return { rows: [] };
      }
      if (q.sql.startsWith('insert into `tmp_datas`')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('update `tmp_datas`')) {
        return { rows: [], numAffectedRows: nextUpdateAffectedRows, numChangedRows: 0n };
      }
      if (q.sql.includes('where `_id` = ?')) {
        return {
          rows: [
            {
              _id: id,
              data_id: Buffer.from('null:vs:undefined', 'utf8'),
              data: 'null',
              data_is_null: 0,
              expire_at: expireAt
            }
          ]
        };
      }
      if (q.sql.includes('JSON_CONTAINS_PATH')) {
        return {
          rows: [
            {
              _id: id,
              data_id: Buffer.from('active:undef', 'utf8'),
              data: null,
              data_is_null: 1,
              expire_at: expireAt
            }
          ]
        };
      }
      if (q.sql.includes('select `data_id` from `tmp_datas`')) {
        return {
          rows: [{ data_id: Buffer.from('valid-id', 'utf8') }, { data_id: 123 }]
        };
      }
      if (q.sql.includes('`data_id_hash` = ?') && q.sql.includes('`data_id` = ?')) {
        return {
          rows: [
            {
              _id: id,
              data_id: Buffer.from('scalar:text', 'utf8'),
              data: JSON.stringify('plain-scalar'),
              data_is_null: 0,
              expire_at: expireAt
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from `tmp_datas`')) {
        return { rows: [], numAffectedRows: 4n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(TmpDataRepoToken);

    const createdNull = await repo.create({
      data: { _id: id.toUpperCase(), dataId: 'null:vs:undefined', data: null, ttlMs: 60_000 }
    });
    expect(createdNull._id).toBe(id);
    expect(createdNull.data).toBeNull();
    const insertQuery = queries.find((q) => q.sql.startsWith('insert into `tmp_datas`'));
    expect(insertQuery?.sql).toContain('UTC_TIMESTAMP(3)');
    expect(insertQuery?.sql).not.toContain('NOW(3)');

    // data_is_null = 1 maps to omitted/undefined data
    const activeUndef = await repo.findActiveByDataId({
      dataId: 'active:undef',
      match: { code: { op: 'exists', exists: true }, extra: { op: 'eq', value: 'v1' } }
    });
    expect(activeUndef).toBeDefined();
    expect(activeUndef?.data).toBeUndefined();
    expect('data' in activeUndef!).toBe(false);

    // JSON text string scalar is preserved after single JSON.parse (SELECT uses CAST(data AS CHAR))
    const scalarText = await repo.findActiveByDataId({ dataId: 'scalar:text' });
    expect(scalarText?.data).toBe('plain-scalar');
    const scalarSelect = queries.find(
      (q) =>
        q.sql.startsWith('select ') &&
        q.sql.includes('`data_id_hash` = ?') &&
        q.sql.includes('`data_id` = ?') &&
        !q.sql.includes('JSON_CONTAINS_PATH')
    );
    expect(scalarSelect?.sql).toContain('CAST(`data` AS CHAR)');
    expect(scalarSelect?.parameters).toEqual([
      hashStr('scalar:text'),
      Buffer.from('scalar:text', 'utf8')
    ]);

    // findActiveDataIds validates rows via parseList (Warn & Skip malformed rows)
    expect(await repo.findActiveDataIds({ dataIds: ['valid-id', 'bad-id'] })).toEqual(['valid-id']);

    // updateIfActive maps numUpdatedRows -> matchedCount and numChangedRows -> modifiedCount
    expect(
      await repo.updateIfActive({
        data: { dataId: 'same:val', data: { v: 1 }, ttlMs: 60_000 }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 0 });

    // incrementActiveAttempts parses JSON text, enforces expire_at > UTC_TIMESTAMP(3) in UPDATE, and checks hit count
    const inc = await repo.incrementActiveAttempts({
      data: { dataId: 'attempt:key', maxAttempts: 3 }
    });
    expect(inc?.data).toEqual({ targetX: 42, attempts: 2 });
    const attemptUpdateQuery = queries.find(
      (q) => q.sql.startsWith('update `tmp_datas`') && q.sql.includes('where `_id` = ?')
    );
    expect(attemptUpdateQuery?.sql).toContain('`expire_at` > UTC_TIMESTAMP(3)');
    expect(
      queries.some((q) => q.sql.includes('for update') && !q.sql.includes('skip locked'))
    ).toBe(true);

    nextUpdateAffectedRows = 0n;
    expect(
      await repo.incrementActiveAttempts({
        data: { dataId: 'attempt:expired-race', maxAttempts: 3 }
      })
    ).toBeNull();

    // deleteByDataIdPrefix uses sqlBinaryLikeWithEscape (raw UTF-8 Buffer + ESCAPE '!' for VARBINARY index scan)
    expect(await repo.deleteByDataIdPrefix({ prefix: 'team_1%!_\\a' })).toBe(4);
    const delPrefixQuery = queries.find((q) => q.sql.includes("ESCAPE '!'"));
    expect(delPrefixQuery?.sql).toContain("`data_id` LIKE ? ESCAPE '!'");
    expect(delPrefixQuery?.sql).toContain('limit ?');
    expect(delPrefixQuery?.sql).not.toContain('CONVERT(');
    expect(delPrefixQuery?.parameters).toEqual([Buffer.from('team!_1!%!!!_\\a%', 'utf8'), 500]);
  });
});

describe('TmpDataRepository MongoDB index definition guard', () => {
  it('upgrades a collection with the 4 frozen legacy indexes in place with zero drift or missing indexes', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const { report: syncSummary } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: tmpDataMongoCollection,
        legacyIndexes: [
          { key: { dataId: 1 }, options: { unique: true, name: 'dataId_1' } },
          { key: { dataId: -1 }, options: { name: 'dataId_-1' } },
          {
            key: { 'data.teamId': 1, 'data.tmbId': 1 },
            options: {
              name: 'data.teamId_1_data.tmbId_1',
              partialFilterExpression: {
                'data.teamId': { $exists: true },
                'data.tmbId': { $exists: true }
              }
            }
          },
          { key: { expireAt: -1 }, options: { name: 'expireAt_-1', expireAfterSeconds: 5 } }
        ]
      });
      expect(syncSummary.created).toEqual([]);
      expect(syncSummary.skippedExisting).toHaveLength(4);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [tmpDataMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
      expect(inspectReport.legacyOrCustomerIndexes).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

describe('TmpDataRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [tmpDataMongoCollection],
    oceanBaseTables: [TmpDataTableName],
    oceanBaseDdls: [TMP_DATA_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TmpDataRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects wrong-datasource, wrong-dialect, and unregistered DbSessions before early returns', async () => {
        const rawMongoSession =
          ctx.dialect === 'mongo'
            ? await getDbRuntime('mongo')
                .bindMongoModel<TmpDataMongoDoc, Model<TmpDataMongoDoc>>(tmpDataMongoCollection)
                .db.startSession()
            : undefined;
        const nativeTx: unknown = rawMongoSession ?? { engine: 'oceanbase-test' };

        try {
          const wrongDatasourceTx = createManagedDbSession({
            dialect: ctx.dialect,
            datasource: 'log',
            nativeTx
          }).session;

          await expect(
            repo.create({ data: { dataId: 'txguard', ttlMs: 60_000 }, tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.createIfInactive({
              data: { dataId: 'txguard', ttlMs: 60_000 },
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.upsert({ data: { dataId: 'txguard', ttlMs: 60_000 }, tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.updateIfActive({
              data: { dataId: 'txguard', ttlMs: 60_000 },
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findActiveByDataId({ dataId: '', tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findActiveDataIds({ dataIds: [], tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.deleteActiveByDataId({ dataId: '', tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.deleteByDataIdPrefix({ prefix: '', tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.incrementActiveAttempts({
              data: { dataId: 'txguard', maxAttempts: 3 },
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(/datasource mismatch/i);

          const foreignDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
          const foreignDialectTx = createManagedDbSession({
            dialect: foreignDialect,
            datasource: 'main',
            nativeTx: { engine: `${foreignDialect}-mock` }
          }).session;
          await expect(
            repo.create({ data: { dataId: 'txguard', ttlMs: 60_000 }, tx: foreignDialectTx })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.createIfInactive({
              data: { dataId: 'txguard', ttlMs: 60_000 },
              tx: foreignDialectTx
            })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.upsert({ data: { dataId: 'txguard', ttlMs: 60_000 }, tx: foreignDialectTx })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.updateIfActive({
              data: { dataId: 'txguard', ttlMs: 60_000 },
              tx: foreignDialectTx
            })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.findActiveByDataId({ dataId: '', tx: foreignDialectTx, useReadReplica: true })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.findActiveDataIds({ dataIds: [], tx: foreignDialectTx, useReadReplica: true })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.deleteActiveByDataId({ dataId: '', tx: foreignDialectTx })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.deleteByDataIdPrefix({ prefix: '', tx: foreignDialectTx })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.incrementActiveAttempts({
              data: { dataId: 'txguard', maxAttempts: 3 },
              tx: foreignDialectTx
            })
          ).rejects.toThrow(/dialect mismatch/i);

          const unregisteredManaged = createManagedDbSession({
            dialect: ctx.dialect,
            datasource: 'main',
            nativeTx
          });
          unregisteredManaged.dispose('aborted');
          await expect(
            repo.findActiveByDataId({ dataId: '', tx: unregisteredManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
          await expect(
            repo.create({
              data: { dataId: 'txguard', ttlMs: 60_000 },
              tx: unregisteredManaged.session
            })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
        } finally {
          await rawMongoSession?.endSession();
        }
      });

      it('creates, normalizes reads, and maps dataId and primary-key unique conflicts consistently', async () => {
        const beforeServerNow = await getBackendServerNow(ctx);
        const explicitId = createEntityId();

        const created = await repo.create({
          data: {
            _id: explicitId,
            dataId: 'create:1',
            data: { code: '123456' },
            ttlMs: 60_000
          }
        });
        const afterServerNow = await getBackendServerNow(ctx);

        expect(TmpDataReadSchema.parse(created)).toEqual(created);
        expect(created._id).toBe(explicitId);
        expect(created.dataId).toBe('create:1');
        expect(created.data).toEqual({ code: '123456' });
        expect(created.expireAt.getTime()).toBeGreaterThanOrEqual(
          beforeServerNow.getTime() + 60_000
        );
        expect(created.expireAt.getTime()).toBeLessThanOrEqual(afterServerNow.getTime() + 60_000);

        const dataIdErr = await repo
          .create({
            data: {
              dataId: 'create:1',
              data: { code: '654321' },
              ttlMs: 60_000
            }
          })
          .catch((error: unknown) => error);
        expect(dataIdErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dataIdErr as DbUniqueConflictError).table).toBe(TmpDataCollectionName);
        if (ctx.dialect === 'mongo') {
          expect(isMongoUniqueConflictOnFields({ error: dataIdErr, fields: ['dataId'] })).toBe(
            true
          );
          expect(isMongoUniqueConflictOnFields({ error: dataIdErr, fields: ['_id'] })).toBe(false);
        } else {
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: dataIdErr,
              table: TmpDataTableName,
              keyNames: ['fg_tmp_datas_data_id']
            })
          ).toBe(true);
        }

        const pkErr = await repo
          .create({
            data: {
              _id: explicitId,
              dataId: 'create:distinct-data-id',
              data: { code: '999999' },
              ttlMs: 60_000
            }
          })
          .catch((error: unknown) => error);
        expect(pkErr).toBeInstanceOf(DbUniqueConflictError);
        expect((pkErr as DbUniqueConflictError).table).toBe(TmpDataCollectionName);
        if (ctx.dialect === 'mongo') {
          expect((pkErr as DbUniqueConflictError).constraint).not.toBe('dataId_1');
          expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['_id'] })).toBe(true);
          expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['dataId'] })).toBe(false);
        } else {
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: pkErr,
              table: TmpDataTableName,
              keyNames: ['PRIMARY']
            })
          ).toBe(true);
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: pkErr,
              table: TmpDataTableName,
              keyNames: ['fg_tmp_datas_data_id']
            })
          ).toBe(false);
        }
      });

      it('computes expireAt via DB server clock even when application clock lags behind', async () => {
        const serverNowBefore = await getBackendServerNow(ctx);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(serverNowBefore.getTime() - 40_000);

        const created = await repo.create({
          data: { dataId: 'clock:create', data: { v: 1 }, ttlMs: 30_000 }
        });
        const createdIfInactive = await repo.createIfInactive({
          data: { dataId: 'clock:inactive', data: { v: 2 }, ttlMs: 30_000 }
        });
        const upserted = await repo.upsert({
          data: { dataId: 'clock:upsert', data: { v: 3 }, ttlMs: 30_000 }
        });
        await repo.updateIfActive({
          data: { dataId: 'clock:upsert', data: { v: 4 }, ttlMs: 30_000 }
        });

        for (const record of [created, createdIfInactive, upserted]) {
          expect(record).not.toBeNull();
          expect(record!.expireAt.getTime()).toBeGreaterThanOrEqual(
            serverNowBefore.getTime() + 25_000
          );
        }
        expect((await repo.findActiveByDataId({ dataId: 'clock:create' }))?.expireAt).toEqual(
          created.expireAt
        );
        expect((await repo.findActiveByDataId({ dataId: 'clock:inactive' }))?.expireAt).toEqual(
          createdIfInactive!.expireAt
        );
        expect((await repo.findActiveByDataId({ dataId: 'clock:upsert' }))?.data).toEqual({
          v: 4
        });
      });

      it('handles createIfInactive outside transactions without masking non-dataId errors', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const expired = new Date(serverNow.getTime() - 10_000);

        const first = await repo.createIfInactive({
          data: { dataId: 'inactive:1', data: { v: 1 }, ttlMs: 60_000 }
        });
        expect(first?.data).toEqual({ v: 1 });

        // Active record must reject overwrite
        expect(
          await repo.createIfInactive({
            data: { dataId: 'inactive:1', data: { v: 2 }, ttlMs: 60_000 }
          })
        ).toBeNull();
        expect((await repo.findActiveByDataId({ dataId: 'inactive:1' }))?.data).toEqual({ v: 1 });

        // Expired record must be replaced outside transaction using caller-supplied new _id
        const staleId = createEntityId();
        const replacementId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(staleId),
                  dataId: 'inactive:2',
                  data: { v: 'stale' },
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: staleId,
                  data_id: 'inactive:2',
                  data: JSON.stringify({ v: 'stale' }),
                  expire_at: expired
                }
              }
        );
        const replaced = await repo.createIfInactive({
          data: { _id: replacementId, dataId: 'inactive:2', data: { v: 'fresh' }, ttlMs: 60_000 }
        });
        expect(replaced?._id).toBe(replacementId);
        expect(replaced?._id).not.toBe(staleId);
        expect(replaced?.data).toEqual({ v: 'fresh' });
        const reloadedReplaced = await repo.findActiveByDataId({ dataId: 'inactive:2' });
        expect(reloadedReplaced?._id).toBe(replacementId);
        expect(reloadedReplaced?.data).toEqual({ v: 'fresh' });

        // Expired record replaced outside transaction with an _id already held by another row must throw DbUniqueConflictError
        const conflictStaleId = createEntityId();
        const occupiedId = createEntityId();
        await repo.create({
          data: {
            _id: occupiedId,
            dataId: 'inactive:occupied',
            data: { owner: true },
            ttlMs: 60_000
          }
        });
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(conflictStaleId),
                  dataId: 'inactive:replace-conflict',
                  data: { v: 'stale' },
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: conflictStaleId,
                  data_id: 'inactive:replace-conflict',
                  data: JSON.stringify({ v: 'stale' }),
                  expire_at: expired
                }
              }
        );
        const replacePkErr = await repo
          .createIfInactive({
            data: {
              _id: occupiedId,
              dataId: 'inactive:replace-conflict',
              data: { v: 'overwrite' },
              ttlMs: 60_000
            }
          })
          .catch((error: unknown) => error);
        expect(replacePkErr).toBeInstanceOf(DbUniqueConflictError);
        expect((replacePkErr as DbUniqueConflictError).table).toBe(TmpDataCollectionName);
        expect((await repo.findActiveByDataId({ dataId: 'inactive:occupied' }))?.data).toEqual({
          owner: true
        });

        // Concurrent createIfInactive on missing key: exactly one wins
        const results = await Promise.all(
          Array.from({ length: 4 }, (_, index) =>
            repo.createIfInactive({
              data: { dataId: 'inactive:race', data: { winner: index }, ttlMs: 60_000 }
            })
          )
        );
        expect(results.filter((item) => item !== null)).toHaveLength(1);
        expect(results.filter((item) => item === null)).toHaveLength(3);

        // Non-dataId unique conflict (_id collision on distinct dataId) must map to DbUniqueConflictError and NOT return null
        const existingId = createEntityId();
        await repo.create({
          data: { _id: existingId, dataId: 'inactive:pk-1', data: { a: 1 }, ttlMs: 60_000 }
        });
        const pkErr = await repo
          .createIfInactive({
            data: { _id: existingId, dataId: 'inactive:pk-2', data: { a: 2 }, ttlMs: 60_000 }
          })
          .catch((error: unknown) => error);
        expect(pkErr).toBeInstanceOf(DbUniqueConflictError);
        expect((pkErr as DbUniqueConflictError).table).toBe(TmpDataCollectionName);
        if (ctx.dialect === 'mongo') {
          expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['_id'] })).toBe(true);
          expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['dataId'] })).toBe(false);
        } else {
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: pkErr,
              table: TmpDataTableName,
              keyNames: ['PRIMARY']
            })
          ).toBe(true);
        }
      });

      it('guards createIfInactive inside active transactions without transaction poisoning', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const expired = new Date(serverNow.getTime() - 10_000);

        const txExpiredId = createEntityId();
        const txRequestedNewId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(txExpiredId),
                  dataId: 'tx:inactive:expired',
                  data: { old: true },
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: txExpiredId,
                  data_id: 'tx:inactive:expired',
                  data: JSON.stringify({ old: true }),
                  expire_at: expired
                }
              }
        );
        await repo.upsert({
          data: { dataId: 'tx:inactive:active', data: { old: true }, ttlMs: 60_000 }
        });

        // Must NOT trigger E11000 / 251 NoSuchTransaction on subsequent operations in the same tx
        await runInTransaction(
          async (tx) => {
            const activeAttempt = await repo.createIfInactive({
              data: { dataId: 'tx:inactive:active', data: { newVal: true }, ttlMs: 60_000 },
              tx
            });
            expect(activeAttempt).toBeNull();

            const expiredAttempt = await repo.createIfInactive({
              data: {
                _id: txRequestedNewId,
                dataId: 'tx:inactive:expired',
                data: { newVal: true },
                ttlMs: 60_000
              },
              tx
            });
            // Inside an external transaction, expired replacement preserves the existing _id
            expect(expiredAttempt?._id).toBe(txExpiredId);
            expect(expiredAttempt?.data).toEqual({ newVal: true });

            // Subsequent transactional operation in the SAME tx would fail with 251 if tx had poisoned
            await repo.create({
              data: {
                dataId: 'tx:inactive:followup',
                data: { committed: true },
                ttlMs: 60_000
              },
              tx
            });
          },
          {
            repos: [TmpDataRepoToken]
          }
        );

        expect((await repo.findActiveByDataId({ dataId: 'tx:inactive:active' }))?.data).toEqual({
          old: true
        });
        expect((await repo.findActiveByDataId({ dataId: 'tx:inactive:expired' }))?.data).toEqual({
          newVal: true
        });
        expect((await repo.findActiveByDataId({ dataId: 'tx:inactive:followup' }))?.data).toEqual({
          committed: true
        });

        // Active tx concurrent dataId unique conflict retry (Mongo findOne probe + runInTransaction)
        if (ctx.dialect === 'mongo') {
          const tmpDataModel = getDbRuntime('mongo').bindMongoModel<
            TmpDataMongoDoc,
            Model<TmpDataMongoDoc>
          >(tmpDataMongoCollection);
          let injectedRace = false;
          let txAttempts = 0;
          const retriedResult = await runInTransaction(
            async (tx) => {
              txAttempts += 1;
              let spy: ReturnType<typeof vi.spyOn> | undefined;
              if (!injectedRace) {
                injectedRace = true;
                // 模拟并发事务在 findOne 未见记录后抢先插入同 dataId，触发事务内 createOne 撞唯一键
                await repo.create({
                  data: { dataId: 'tx:inactive:race-retry', data: { racer: true }, ttlMs: 60_000 }
                });
                const emptyProbeQuery = tmpDataModel.findOne({
                  dataId: '__never_exists_race_probe__'
                });
                spy = vi.spyOn(tmpDataModel, 'findOne').mockReturnValueOnce(emptyProbeQuery);
              }
              try {
                return await repo.createIfInactive({
                  data: { dataId: 'tx:inactive:race-retry', data: { loser: true }, ttlMs: 60_000 },
                  tx
                });
              } finally {
                spy?.mockRestore();
              }
            },
            { repos: [TmpDataRepoToken] }
          );
          expect(txAttempts).toBe(2);
          expect(retriedResult).toBeNull();
        }

        // Active tx probe encountering a corrupted expireAt maps to DbRecordCorruptedError via this.parseRow
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  dataId: 'tx:inactive:corrupted-probe',
                  data: { bad: true },
                  expireAt: 'not-a-date'
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: createEntityId(),
                  data_id: 'tx:inactive:corrupted-probe',
                  data: JSON.stringify({ bad: true }),
                  expire_at: null
                }
              }
        );
        await expect(
          runInTransaction(
            async (tx) =>
              repo.createIfInactive({
                data: {
                  dataId: 'tx:inactive:corrupted-probe',
                  data: { v: 1 },
                  ttlMs: 60_000
                },
                tx
              }),
            { repos: [TmpDataRepoToken] }
          )
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // Non-dataId _id collision inside active transaction also maps to DbUniqueConflictError consistently
        const existing = await repo.findActiveByDataId({ dataId: 'tx:inactive:followup' });
        await expect(
          runInTransaction(
            async (tx) =>
              repo.createIfInactive({
                data: {
                  _id: existing!._id,
                  dataId: 'tx:inactive:pk-collision',
                  data: { v: 1 },
                  ttlMs: 60_000
                },
                tx
              }),
            { repos: [TmpDataRepoToken] }
          )
        ).rejects.toThrow(DbUniqueConflictError);
      });

      it('supports upsert with data: null (wechat), updateIfActive, and unset on undefined data', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const expired = new Date(serverNow.getTime() - 10_000);

        const initial = await repo.upsert({
          data: { dataId: 'wechat:login:qr-1', data: null, ttlMs: 60_000 }
        });
        expect(initial.data).toBeNull();

        const updated = await repo.updateIfActive({
          data: { dataId: 'wechat:login:qr-1', data: { openId: 'wx-open-1' }, ttlMs: 120_000 }
        });
        expect(updated).toEqual({ matchedCount: 1, modifiedCount: 1 });

        const loaded = await repo.findActiveByDataId({
          dataId: 'wechat:login:qr-1',
          match: { openId: { op: 'exists', exists: true } }
        });
        expect(loaded?._id).toBe(initial._id);
        expect(loaded?.data).toEqual({ openId: 'wx-open-1' });
        expect(loaded!.expireAt.getTime()).toBeGreaterThanOrEqual(initial.expireAt.getTime());

        // Upserting with undefined data clears stale payload rather than preserving old fields
        const cleared = await repo.upsert({
          data: { dataId: 'wechat:login:qr-1', ttlMs: 120_000 }
        });
        expect(cleared._id).toBe(initial._id);
        expect(cleared.data).toBeUndefined();

        // Expired record cannot be revived by updateIfActive
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  dataId: 'wechat:login:expired',
                  data: null,
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: createEntityId(),
                  data_id: 'wechat:login:expired',
                  data: JSON.stringify(null),
                  expire_at: expired
                }
              }
        );
        const expiredUpdate = await repo.updateIfActive({
          data: { dataId: 'wechat:login:expired', data: { openId: 'wx-open-2' }, ttlMs: 120_000 }
        });
        expect(expiredUpdate).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(await repo.findActiveByDataId({ dataId: 'wechat:login:expired' })).toBeNull();
      });

      it('enforces safe match filters, findActiveDataIds limits, and deleteActiveByDataId', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const expired = new Date(serverNow.getTime() - 10_000);

        await repo.upsert({
          data: {
            dataId: 'code:active:1',
            data: { code: '111111', attempts: 0 },
            ttlMs: 60_000
          }
        });
        await repo.upsert({
          data: { dataId: 'code:active:2', data: { code: '222222' }, ttlMs: 60_000 }
        });
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  dataId: 'code:expired:1',
                  data: { code: '333333' },
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: createEntityId(),
                  data_id: 'code:expired:1',
                  data: JSON.stringify({ code: '333333' }),
                  expire_at: expired
                }
              }
        );

        // Operator-shaped object passed as literal eq value must NOT match string field (NoSQL injection safe)
        expect(
          await repo.findActiveByDataId({
            dataId: 'code:active:1',
            match: { code: { op: 'eq', value: { $ne: '' } } }
          })
        ).toBeNull();

        expect(
          await repo.findActiveByDataId({
            dataId: 'code:active:2',
            match: {
              attempts: { op: 'exists', exists: false },
              code: { op: 'eq', value: '222222' }
            }
          })
        ).not.toBeNull();

        // Invalid field names and undefined eq values fail Zod validation
        await expect(
          repo.findActiveByDataId({
            dataId: 'code:active:1',
            match: { 'user.nested': { op: 'eq', value: 'x' } }
          })
        ).rejects.toThrow(ZodError);
        await expect(
          repo.findActiveByDataId({
            dataId: 'code:active:1',
            match: Object.fromEntries([['constructor', { op: 'eq' as const, value: 'x' }]])
          })
        ).rejects.toThrow(ZodError);
        await expect(
          repo.findActiveByDataId({
            dataId: 'code:active:1',
            // @ts-expect-error 验证运行时 Zod 拦截 undefined eq value
            match: { code: { op: 'eq', value: undefined } }
          })
        ).rejects.toThrow(ZodError);

        // findActiveDataIds dedupes, excludes expired, and respects limit
        const activeIds = await repo.findActiveDataIds({
          dataIds: ['code:active:1', 'code:active:1', 'code:active:2', 'code:expired:1', ''],
          limit: 1
        });
        expect(activeIds).toHaveLength(1);
        expect(['code:active:1', 'code:active:2']).toContain(activeIds[0]);

        const allActiveIds = await repo.findActiveDataIds({
          dataIds: ['code:active:1', 'code:active:2', 'code:expired:1']
        });
        expect(allActiveIds.sort()).toEqual(['code:active:1', 'code:active:2']);

        // Non-matching delete preserves record
        expect(
          await repo.deleteActiveByDataId({
            dataId: 'code:active:1',
            match: { code: { op: 'eq', value: '999999' } }
          })
        ).toBe(0);
        expect(await repo.findActiveByDataId({ dataId: 'code:active:1' })).not.toBeNull();

        // Expired record delete returns 0
        expect(await repo.deleteActiveByDataId({ dataId: 'code:expired:1' })).toBe(0);

        // Transactional deleteActiveByDataId rolls back on abort
        await expect(
          runInTransaction(
            async (tx) => {
              expect(
                await repo.deleteActiveByDataId({
                  dataId: 'code:active:1',
                  match: { code: { op: 'eq', value: '111111' } },
                  tx
                })
              ).toBe(1);
              throw new Error('rollback check');
            },
            {
              repos: [TmpDataRepoToken]
            }
          )
        ).rejects.toThrow('rollback check');
        expect(await repo.findActiveByDataId({ dataId: 'code:active:1' })).not.toBeNull();

        expect(
          await repo.deleteActiveByDataId({
            dataId: 'code:active:1',
            match: { code: { op: 'eq', value: '111111' } }
          })
        ).toBe(1);
        expect(await repo.findActiveByDataId({ dataId: 'code:active:1' })).toBeNull();
      });

      it('escapes regex metacharacters in deleteByDataIdPrefix and isolates sibling prefixes', async () => {
        const targetPrefix = 'cache:a.b+c[1](x)*?^$\\--';
        await repo.upsert({
          data: { dataId: `${targetPrefix}u1`, data: { v: 1 }, ttlMs: 60_000 }
        });
        await repo.upsert({
          data: { dataId: `${targetPrefix}u2`, data: { v: 2 }, ttlMs: 60_000 }
        });
        // Sibling key where unescaped `.` / `+` would match if not escaped
        await repo.upsert({
          data: { dataId: 'cache:aXbccc1x^$\\--u3', data: { v: 3 }, ttlMs: 60_000 }
        });
        await repo.upsert({
          data: { dataId: `other:${targetPrefix}u4`, data: { v: 4 }, ttlMs: 60_000 }
        });

        await expect(
          runInTransaction(
            async (tx) => {
              expect(await repo.deleteByDataIdPrefix({ prefix: targetPrefix, tx })).toBe(2);
              throw new Error('abort prefix delete');
            },
            {
              repos: [TmpDataRepoToken]
            }
          )
        ).rejects.toThrow('abort prefix delete');

        expect(await repo.deleteByDataIdPrefix({ prefix: targetPrefix })).toBe(2);
        expect(await repo.findActiveByDataId({ dataId: `${targetPrefix}u1` })).toBeNull();
        expect(await repo.findActiveByDataId({ dataId: 'cache:aXbccc1x^$\\--u3' })).not.toBeNull();
        expect(await repo.findActiveByDataId({ dataId: `other:${targetPrefix}u4` })).not.toBeNull();
      });

      it('fails closed when deleteByDataIdPrefix omits tx with maxRows or exceeds maxRows, rolls back sibling writes, and allows out-of-tx cleanup', async () => {
        for (const invalidMaxRows of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            runInTransaction(
              (tx) => repo.deleteByDataIdPrefix({ prefix: '', maxRows: invalidMaxRows, tx }),
              { repos: [TmpDataRepoToken] }
            )
          ).rejects.toBeInstanceOf(RangeError);
        }

        const prefixA = 'budget--team-a--';
        const prefixB = 'budget--team-b--';
        const sentinelKey = 'budget--sentinel';
        for (let i = 0; i < 12; i += 1) {
          await repo.upsert({
            data: { dataId: `${prefixA}${i}`, data: { i }, ttlMs: 600_000 }
          });
        }
        for (let i = 0; i < 2; i += 1) {
          await repo.upsert({
            data: { dataId: `${prefixB}${i}`, data: { i }, ttlMs: 600_000 }
          });
        }

        // 运行期绕过编译期判别联合校验：无 tx 传 maxRows（含空前缀早退路径）必须在任何写入前抛 RangeError，且 12 条与异队 2 条全部原样保留。
        await expect(
          Reflect.apply(repo.deleteByDataIdPrefix, repo, [{ prefix: '', maxRows: 10 }])
        ).rejects.toBeInstanceOf(RangeError);
        await expect(
          Reflect.apply(repo.deleteByDataIdPrefix, repo, [{ prefix: prefixA, maxRows: 10 }])
        ).rejects.toBeInstanceOf(RangeError);
        // 传入未开启活跃事务的托管会话时同样必须 fail-closed 抛 RangeError。
        const inactiveManaged = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'main',
          nativeTx: undefined
        });
        try {
          await expect(
            repo.deleteByDataIdPrefix({
              prefix: prefixA,
              maxRows: 10,
              tx: inactiveManaged.session
            })
          ).rejects.toBeInstanceOf(RangeError);
        } finally {
          inactiveManaged.dispose('aborted');
        }
        expect(
          (
            await repo.findActiveDataIds({
              dataIds: Array.from({ length: 12 }, (_, i) => `${prefixA}${i}`)
            })
          ).length
        ).toBe(12);
        expect(
          (
            await repo.findActiveDataIds({
              dataIds: [`${prefixB}0`, `${prefixB}1`]
            })
          ).length
        ).toBe(2);

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.upsert({
                data: { dataId: sentinelKey, data: { written: true }, ttlMs: 600_000 },
                tx
              });
              await repo.deleteByDataIdPrefix({ prefix: prefixA, maxRows: 10, tx });
            },
            { repos: [TmpDataRepoToken] }
          )
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof DbBoundedDeleteBudgetError &&
            error instanceof DbError &&
            error.code === 'DB_OPERATION_FAILED' &&
            error.maxRows === 10 &&
            error.table.length > 0
        );

        expect(await repo.findActiveByDataId({ dataId: sentinelKey })).toBeNull();
        expect(
          (
            await repo.findActiveDataIds({
              dataIds: Array.from({ length: 12 }, (_, i) => `${prefixA}${i}`)
            })
          ).length
        ).toBe(12);
        expect(
          (
            await repo.findActiveDataIds({
              dataIds: [`${prefixB}0`, `${prefixB}1`]
            })
          ).length
        ).toBe(2);

        expect(await repo.deleteByDataIdPrefix({ prefix: prefixA })).toBe(12);
        expect(await repo.findActiveByDataId({ dataId: `${prefixA}0` })).toBeNull();
        expect(await repo.findActiveByDataId({ dataId: `${prefixB}0` })).not.toBeNull();

        for (let i = 0; i < 12; i += 1) {
          await repo.upsert({
            data: { dataId: `${prefixA}${i}`, data: { i }, ttlMs: 600_000 }
          });
        }
        expect(
          await runInTransaction(
            (tx) => repo.deleteByDataIdPrefix({ prefix: prefixA, maxRows: 12, tx }),
            { repos: [TmpDataRepoToken] }
          )
        ).toBe(12);
        expect(await repo.findActiveByDataId({ dataId: `${prefixA}0` })).toBeNull();
        expect(await repo.findActiveByDataId({ dataId: `${prefixB}0` })).not.toBeNull();
      });

      it('atomically enforces maxAttempts in incrementActiveAttempts under concurrency', async () => {
        const serverNow = await getBackendServerNow(ctx);
        const expired = new Date(serverNow.getTime() - 10_000);

        const active = await repo.upsert({
          data: {
            dataId: 'puzzle:login:ch-1',
            data: { targetX: 42, attempts: 0 },
            ttlMs: 60_000
          }
        });
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TmpDataCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  dataId: 'puzzle:login:expired',
                  data: { targetX: 42, attempts: 0 },
                  expireAt: expired
                }
              }
            : {
                table: TmpDataTableName,
                row: {
                  _id: createEntityId(),
                  data_id: 'puzzle:login:expired',
                  data: JSON.stringify({ targetX: 42, attempts: 0 }),
                  expire_at: expired
                }
              }
        );

        expect(
          await repo.incrementActiveAttempts({
            data: { dataId: 'puzzle:login:expired', maxAttempts: 3 }
          })
        ).toBeNull();

        const outcomes = await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.incrementActiveAttempts({
              data: { dataId: 'puzzle:login:ch-1', maxAttempts: 3 }
            })
          )
        );

        const claimed = outcomes.filter((item): item is NonNullable<typeof item> => item !== null);
        const rejected = outcomes.filter((item) => item === null);

        expect(claimed).toHaveLength(3);
        expect(rejected).toHaveLength(3);
        expect(claimed.map((row) => (row.data as { attempts: number }).attempts).sort()).toEqual([
          1, 2, 3
        ]);
        expect(claimed.every((row) => row.expireAt.getTime() === active.expireAt.getTime())).toBe(
          true
        );
      });

      it('uses indexed plans and avoids full scans on active and prefix queries', async () => {
        for (let i = 0; i < 8; i++) {
          await repo.upsert({
            data: {
              dataId: `my_models--team-a--member-${i}`,
              data: { teamId: 'team-a', tmbId: `member-${i}` },
              ttlMs: 60_000
            }
          });
        }

        if (ctx.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          // Seed 600+ noise rows so optimizer chooses index plans after ANALYZE TABLE
          const noiseRows = Array.from({ length: 600 }, (_, i) => ({
            _id: createEntityId(),
            data_id: Buffer.from(`noise-tenant-${i}`, 'utf8'),
            data: JSON.stringify({ idx: i }),
            expire_at: new Date(Date.now() + 60_000)
          }));
          noiseRows.push(
            {
              _id: createEntityId(),
              data_id: Buffer.from('expired-create-if-inactive-target', 'utf8'),
              data: JSON.stringify({ code: 'stale' }),
              expire_at: new Date(Date.now() - 10_000)
            },
            {
              _id: createEntityId(),
              data_id: Buffer.from('expired-self-tx-target', 'utf8'),
              data: JSON.stringify({ code: 'stale-self-tx' }),
              expire_at: new Date(Date.now() - 10_000)
            }
          );
          await obDb.insertInto(TmpDataTableName).values(noiseRows).execute();
          await sql.raw(`ANALYZE TABLE \`${TmpDataTableName}\``).execute(obDb);

          const { captureNonTx, captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<TmpDataDatabase>({
              executor: obDb,
              repoToken: TmpDataRepoToken
            });

          const assertNoFullScanWithIndex = (
            plans: Array<{ sql: string; plan: string }>,
            filter: (p: { sql: string; plan: string }) => boolean,
            expectedPattern: string | RegExp
          ) => {
            const matched = plans.filter(filter);
            expect(matched.length).toBeGreaterThan(0);
            for (const entry of matched) {
              if (typeof expectedPattern === 'string') {
                expect(entry.plan, entry.sql).toContain(expectedPattern);
              } else {
                expect(entry.plan, entry.sql).toMatch(expectedPattern);
              }
              expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
            }
          };

          const findActivePlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                (await repo.findActiveByDataId({ dataId: 'my_models--team-a--member-3' }))?.dataId
              ).toBe('my_models--team-a--member-3');
            })
          );
          assertNoFullScanWithIndex(
            findActivePlans,
            (p) => p.sql.toLowerCase().startsWith('select '),
            'fg_tmp_datas_data_id'
          );

          const findIdsPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.findActiveDataIds({
                  dataIds: ['my_models--team-a--member-1', 'my_models--team-a--member-2']
                })
              ).toHaveLength(2);
            })
          );
          assertNoFullScanWithIndex(
            findIdsPlans,
            (p) => p.sql.toLowerCase().startsWith('select '),
            'fg_tmp_datas_data_id'
          );

          const updateActivePlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.updateIfActive({
                  data: {
                    dataId: 'my_models--team-a--member-3',
                    data: { attempts: 1, updated: true },
                    ttlMs: 60_000
                  }
                })
              ).toEqual({ matchedCount: 1, modifiedCount: 1 });
            })
          );
          assertNoFullScanWithIndex(
            updateActivePlans,
            (p) => p.sql.toLowerCase().startsWith('update '),
            'fg_tmp_datas_data_id'
          );

          // 自开事务过期替换路径（无外部 tx）：捕获事务内 FOR UPDATE、过期 DELETE 及写后按 _id 回读的真实执行计划
          const executorProto = Object.getPrototypeOf(obDb.getExecutor()) as {
            executeQuery: (compiledQuery: CompiledQuery) => Promise<unknown>;
          };
          const selfTxSpy = vi.spyOn(executorProto, 'executeQuery');
          let selfTxCaptured: CompiledQuery[] = [];
          try {
            expect(
              await repo.createIfInactive({
                data: {
                  dataId: 'expired-self-tx-target',
                  data: { code: 'replaced-self-tx' },
                  ttlMs: 60_000
                }
              })
            ).not.toBeNull();
            selfTxCaptured = selfTxSpy.mock.calls
              .map((call) => call[0])
              .filter((q) => /^\s*(select|update|delete)\b/i.test(q.sql));
          } finally {
            selfTxSpy.mockRestore();
          }
          const selfTxPlans = await explainQueries(selfTxCaptured);
          assertNoFullScanWithIndex(
            selfTxPlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('`data_id` = ?'),
            'fg_tmp_datas_data_id'
          );
          assertNoFullScanWithIndex(
            selfTxPlans,
            (p) => p.sql.toLowerCase().startsWith('delete '),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );
          assertNoFullScanWithIndex(
            selfTxPlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('where `_id` = ?'),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );

          // 外传事务分支（createIfInactive 原地 UPDATE、upsert、incrementActiveAttempts）
          const createInactivePlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(
                await repo.createIfInactive({
                  data: {
                    dataId: 'expired-create-if-inactive-target',
                    data: { code: 'fresh' },
                    ttlMs: 60_000
                  },
                  tx
                })
              ).not.toBeNull();
            })
          );
          assertNoFullScanWithIndex(
            createInactivePlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('`data_id` = ?'),
            'fg_tmp_datas_data_id'
          );
          assertNoFullScanWithIndex(
            createInactivePlans,
            (p) => p.sql.toLowerCase().startsWith('update '),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );
          assertNoFullScanWithIndex(
            createInactivePlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('where `_id` = ?'),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );

          const upsertPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              await repo.upsert({
                data: {
                  dataId: 'expired-create-if-inactive-target',
                  data: { code: 'upserted', attempts: 0 },
                  ttlMs: 60_000
                },
                tx
              });
            })
          );
          assertNoFullScanWithIndex(
            upsertPlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('`data_id` = ?'),
            'fg_tmp_datas_data_id'
          );
          assertNoFullScanWithIndex(
            upsertPlans,
            (p) => p.sql.toLowerCase().startsWith('update '),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );

          const incAttemptsPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              // 使用已存在的活跃记录（先通过 upsert 写入 attempts: 0）验证 FOR UPDATE + UPDATE 计划
              await repo.upsert({
                data: {
                  dataId: 'expired-create-if-inactive-target',
                  data: { code: 'attempt-seed', attempts: 0 },
                  ttlMs: 60_000
                },
                tx
              });
              const updated = await repo.incrementActiveAttempts({
                data: {
                  dataId: 'expired-create-if-inactive-target',
                  maxAttempts: 5
                },
                tx
              });
              expect((updated?.data as { attempts: number })?.attempts).toBe(1);
            })
          );
          assertNoFullScanWithIndex(
            incAttemptsPlans,
            (p) => p.sql.toLowerCase().startsWith('select ') && p.sql.includes('`data_id` = ?'),
            'fg_tmp_datas_data_id'
          );
          assertNoFullScanWithIndex(
            incAttemptsPlans,
            (p) => p.sql.toLowerCase().startsWith('update '),
            /TABLE GET\s*\|\s*tmp_datas[\s\S]*range_key\(\[tmp_datas\._id\]\)/
          );

          const delActivePlans = await explainQueries(
            await captureNonTx(async () => {
              expect(await repo.deleteActiveByDataId({ dataId: 'expired-self-tx-target' })).toBe(1);
            })
          );
          assertNoFullScanWithIndex(
            delActivePlans,
            (p) => p.sql.toLowerCase().startsWith('delete '),
            'fg_tmp_datas_data_id'
          );

          const txDelPrefixPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(await repo.deleteByDataIdPrefix({ prefix: 'my_models--team-a--', tx })).toBe(
                8
              );
            })
          );
          assertNoFullScanWithIndex(
            txDelPrefixPlans,
            (p) => p.sql.toLowerCase().startsWith('delete '),
            'fg_tmp_datas_data_id_prefix'
          );

          const delPrefixPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(await repo.deleteByDataIdPrefix({ prefix: 'my_models--team-a--' })).toBe(8);
            })
          );
          assertNoFullScanWithIndex(
            delPrefixPlans,
            (p) => p.sql.toLowerCase().startsWith('delete '),
            'fg_tmp_datas_data_id_prefix'
          );
          return;
        }

        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
        const model = getDbRuntime('mongo').bindMongoModel<TmpDataMongoDoc, Model<TmpDataMongoDoc>>(
          tmpDataMongoCollection
        );
        const findOneSpy = vi.spyOn(model, 'findOne');
        const { explain: findOnePlan } = await captureAndExplainMongoQuery({
          model,
          method: 'findOne',
          run: () => repo.findActiveByDataId({ dataId: 'my_models--team-a--member-3' })
        });
        expect(findOneSpy).toHaveBeenCalledWith(
          expect.objectContaining({ dataId: 'my_models--team-a--member-3' }),
          { _id: 1, dataId: 1, data: 1, expireAt: 1 },
          expect.any(Object)
        );
        findOneSpy.mockRestore();
        expect(findOnePlan.hasCollscan).toBe(false);
        expect(findOnePlan.usesIndex('dataId_1')).toBe(true);

        const findManySpy = vi.spyOn(model, 'find');
        const { explain: findManyPlan } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () =>
            repo.findActiveDataIds({
              dataIds: ['my_models--team-a--member-1', 'my_models--team-a--member-2']
            })
        });
        expect(findManySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            dataId: { $in: ['my_models--team-a--member-1', 'my_models--team-a--member-2'] }
          }),
          { _id: 0, dataId: 1 },
          expect.any(Object)
        );
        findManySpy.mockRestore();
        expect(findManyPlan.hasCollscan).toBe(false);
        expect(findManyPlan.usesIndex('dataId_1')).toBe(true);

        // Verify non-tx deleteByDataIdPrefix pages via dataId_1 IXSCAN and deletes by _id_ hint (no COLLSCAN)
        const { explain: prefixFindExplain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.deleteByDataIdPrefix({ prefix: 'my_models--team-a--' })
        });
        expect(prefixFindExplain.hasCollscan).toBe(false);
        expect(prefixFindExplain.usesIndex('dataId_1')).toBe(true);

        await repo.upsert({
          data: {
            dataId: 'my_models--team-a--delete-explain',
            data: { teamId: 'team-a', tmbId: 'delete-explain' },
            ttlMs: 60_000
          }
        });
        const { explain: prefixDeleteExplain } = await captureAndExplainMongoQuery({
          model,
          method: 'deleteMany',
          run: () => repo.deleteByDataIdPrefix({ prefix: 'my_models--team-a--' })
        });
        expect(prefixDeleteExplain.hasCollscan).toBe(false);
        expect(prefixDeleteExplain.usesIndex('_id_')).toBe(true);

        // Verify TTL index expireAt_-1 supports range scans
        const ttlPlan = inspectMongoExplainResult(
          await model.collection.find({ expireAt: { $lte: serverNow } }).explain('executionStats')
        );
        expect(ttlPlan.hasCollscan).toBe(false);
        expect(ttlPlan.usesIndex('expireAt_-1')).toBe(true);
      });

      it('finds 501 active dataIds across chunks without dropping records', async () => {
        const total = 501;
        const futureExpiry = new Date((await getBackendServerNow(ctx)).getTime() + 120_000);
        const ids = Array.from({ length: total }, (_, i) => `chunk-tmp-${i}`);
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<
            TmpDataMongoDoc,
            Model<TmpDataMongoDoc>
          >(tmpDataMongoCollection);
          await model.insertMany(
            ids.map((dataId) => ({ _id: new Types.ObjectId(), dataId, expireAt: futureExpiry }))
          );
        } else {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          for (let offset = 0; offset < ids.length; offset += 250) {
            await obDb
              .insertInto(TmpDataTableName)
              .values(
                ids.slice(offset, offset + 250).map((dataId) => ({
                  _id: createEntityId(),
                  data_id: Buffer.from(dataId, 'utf8'),
                  data: null,
                  expire_at: futureExpiry
                }))
              )
              .execute();
          }
        }

        const found = await repo.findActiveDataIds({ dataIds: ids, limit: 600 });
        expect(new Set(found)).toEqual(new Set(ids));
        expect(found).toHaveLength(total);
      });

      it('round-trips JSON string scalars without double parsing across both engines', async () => {
        const cases = [
          { key: 'scalar:num-str', value: '123' },
          { key: 'scalar:bool-str', value: 'true' },
          { key: 'scalar:null-str', value: 'null' },
          { key: 'scalar:json-str', value: '{"a":1}' },
          { key: 'scalar:plain-str', value: 'hello' }
        ];
        for (const item of cases) {
          const created = await repo.upsert({
            data: { dataId: item.key, data: item.value, ttlMs: 60_000 }
          });
          expect(created.data).toBe(item.value);
          expect(typeof created.data).toBe('string');

          const loaded = await repo.findActiveByDataId({ dataId: item.key });
          expect(loaded?.data).toBe(item.value);
          expect(typeof loaded?.data).toBe('string');
        }
      });

      it('enforces NO-PAD trailing-space distinction for dataId reads, lists, updates, deletes, createIfInactive, and upsert', async () => {
        const created = await repo.upsert({
          data: { dataId: 'tmp-space-key', data: { v: 1 }, ttlMs: 60_000 }
        });
        expect(await repo.findActiveByDataId({ dataId: 'tmp-space-key ' })).toBeNull();
        expect(await repo.findActiveDataIds({ dataIds: ['tmp-space-key '] })).toEqual([]);
        expect(await repo.findActiveDataIds({ dataIds: ['tmp-space-key ', 'other'] })).toEqual([]);
        expect(
          await repo.updateIfActive({
            data: { dataId: 'tmp-space-key ', data: { v: 2 }, ttlMs: 60_000 }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(await repo.deleteActiveByDataId({ dataId: 'tmp-space-key ' })).toBe(0);

        // createIfInactive 与 upsert 对尾空格不同的 dataId 均独立共存，完全重复时保持互斥/原地更新
        const createdSpaced = await repo.createIfInactive({
          data: { dataId: 'tmp-space-key ', data: { v: 2 }, ttlMs: 60_000 }
        });
        expect(createdSpaced).not.toBeNull();
        expect(createdSpaced?.dataId).toBe('tmp-space-key ');
        expect(createdSpaced?._id).not.toBe(created._id);
        expect(
          await repo.createIfInactive({
            data: { dataId: 'tmp-space-key ', data: { v: 3 }, ttlMs: 60_000 }
          })
        ).toBeNull();

        const upsertedSpaced = await repo.upsert({
          data: { dataId: 'tmp-space-key ', data: { v: 4 }, ttlMs: 60_000 }
        });
        expect(upsertedSpaced._id).toBe(createdSpaced?._id);
        expect(upsertedSpaced.data).toEqual({ v: 4 });

        const upsertedDoubleSpaced = await repo.upsert({
          data: { dataId: 'tmp-space-key  ', data: { v: 5 }, ttlMs: 60_000 }
        });
        expect(upsertedDoubleSpaced._id).not.toBe(created._id);
        expect(upsertedDoubleSpaced._id).not.toBe(createdSpaced?._id);
        expect(upsertedDoubleSpaced.dataId).toBe('tmp-space-key  ');

        expect((await repo.findActiveByDataId({ dataId: 'tmp-space-key' }))?.data).toEqual({
          v: 1
        });
        expect((await repo.findActiveByDataId({ dataId: 'tmp-space-key ' }))?.data).toEqual({
          v: 4
        });
        expect((await repo.findActiveByDataId({ dataId: 'tmp-space-key  ' }))?.data).toEqual({
          v: 5
        });
        expect(
          (
            await repo.findActiveDataIds({
              dataIds: ['tmp-space-key', 'tmp-space-key ', 'tmp-space-key  ']
            })
          ).sort()
        ).toEqual(['tmp-space-key', 'tmp-space-key ', 'tmp-space-key  '].sort());

        expect(await repo.deleteActiveByDataId({ dataId: 'tmp-space-key ' })).toBe(1);
        expect(await repo.deleteActiveByDataId({ dataId: 'tmp-space-key  ' })).toBe(1);
        expect(await repo.findActiveByDataId({ dataId: 'tmp-space-key' })).not.toBeNull();
        expect(await repo.deleteActiveByDataId({ dataId: 'tmp-space-key' })).toBe(1);
      });

      it('round-trips unbounded emoji (2049B) and >4KB dataId keys identically across both engines', async () => {
        const samples = [
          {
            dataId: `a${'😀'.repeat(512)}`,
            prefix: `a${'😀'.repeat(20)}`
          },
          {
            dataId: `long\\data'"${'k'.repeat(4_097)} `,
            prefix: `long\\data'"${'k'.repeat(200)}`
          }
        ];
        for (const { dataId, prefix } of samples) {
          const created = await repo.create({
            data: { dataId, data: { code: 'init', attempts: 0 }, ttlMs: 60_000 }
          });
          expect(created.dataId).toBe(dataId);
          expect((await repo.findActiveByDataId({ dataId }))?._id).toBe(created._id);
          expect(await repo.findActiveDataIds({ dataIds: [dataId] })).toEqual([dataId]);

          // Active createIfInactive must return null (unique conflict on data_id_hash)
          expect(
            await repo.createIfInactive({
              data: { dataId, data: { code: 'blocked' }, ttlMs: 60_000 }
            })
          ).toBeNull();

          const spacedVariant = dataId.endsWith(' ') ? dataId.trimEnd() : `${dataId} `;
          expect(await repo.findActiveByDataId({ dataId: spacedVariant })).toBeNull();
          expect(await repo.deleteActiveByDataId({ dataId: spacedVariant })).toBe(0);

          expect(
            await repo.updateIfActive({
              data: { dataId, data: { code: 'upd', attempts: 0 }, ttlMs: 60_000 }
            })
          ).toEqual({ matchedCount: 1, modifiedCount: 1 });
          expect(
            (await repo.incrementActiveAttempts({ data: { dataId, maxAttempts: 2 } }))?.data
          ).toEqual({ code: 'upd', attempts: 1 });
          expect(
            (await repo.upsert({ data: { dataId, data: { code: 'upserted' }, ttlMs: 60_000 } }))._id
          ).toBe(created._id);

          expect(await repo.deleteActiveByDataId({ dataId })).toBe(1);
          expect(await repo.findActiveByDataId({ dataId })).toBeNull();

          await repo.create({
            data: { dataId, data: { code: 'prefix-del' }, ttlMs: 60_000 }
          });
          expect(await repo.deleteByDataIdPrefix({ prefix })).toBe(1);
          expect(await repo.findActiveByDataId({ dataId })).toBeNull();
        }
      });

      if (backend.dialect === 'mongo') {
        it('bounds non-tx deleteByDataIdPrefix to 500 _id rows per batch after in-tx budget rollback and keeps sibling prefixes intact', async () => {
          const model = getDbRuntime('mongo').bindMongoModel<
            TmpDataMongoDoc,
            Model<TmpDataMongoDoc>
          >(tmpDataMongoCollection);
          const futureExpireAt = new Date((await getBackendServerNow(ctx)).getTime() + 600_000);
          const prefixA = 'mongo-bounded-prefix--team-a--';
          const prefixB = 'mongo-bounded-prefix--team-b--';
          const targetRows = Array.from({ length: 1_201 }, (_, i) => ({
            _id: new Types.ObjectId(),
            dataId: `${prefixA}member-${i}`,
            data: { i },
            expireAt: futureExpireAt
          }));
          const siblingRows = Array.from({ length: 2 }, (_, i) => ({
            _id: new Types.ObjectId(),
            dataId: `${prefixB}member-${i}`,
            data: { i },
            expireAt: futureExpireAt
          }));
          for (let offset = 0; offset < targetRows.length; offset += 500) {
            await model.insertMany(targetRows.slice(offset, offset + 500));
          }
          await model.insertMany(siblingRows);

          const countPrefix = (prefix: string) =>
            model.countDocuments({ dataId: { $regex: new RegExp(`^${prefix}`) } });

          // In-tx maxRows overflow must roll back cleanly without deleting any row.
          await expect(
            runInTransaction(
              (tx) => repo.deleteByDataIdPrefix({ prefix: prefixA, maxRows: 1_000, tx }),
              { repos: [TmpDataRepoToken] }
            )
          ).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof DbBoundedDeleteBudgetError && error.maxRows === 1_000
          );
          expect(await countPrefix(prefixA)).toBe(1_201);
          expect(await countPrefix(prefixB)).toBe(2);

          const batchSizes: number[] = [];
          const deleteManySpy = vi.spyOn(model, 'deleteMany');
          try {
            expect(await repo.deleteByDataIdPrefix({ prefix: prefixA })).toBe(1_201);
            for (const [filter] of deleteManySpy.mock.calls) {
              const idCond = (filter as { _id?: { $in?: unknown[] } })._id;
              expect(Array.isArray(idCond?.$in)).toBe(true);
              const size = idCond!.$in!.length;
              expect(size).toBeGreaterThan(0);
              expect(size).toBeLessThanOrEqual(500);
              expect((filter as { dataId?: { $regex?: unknown } }).dataId?.$regex).toBeInstanceOf(
                RegExp
              );
              batchSizes.push(size);
            }
          } finally {
            deleteManySpy.mockRestore();
          }

          expect(batchSizes).toEqual([500, 500, 201]);
          expect(await countPrefix(prefixA)).toBe(0);
          expect(await countPrefix(prefixB)).toBe(2);
        }, 60_000);
      }

      if (backend.dialect === 'oceanbase') {
        it('round-trips JSON quotes/backslashes and dataId backslashes across all writes/reads/deletes under NO_BACKSLASH_ESCAPES', async () => {
          const specialDataId = "tmp\\bs'key:1";
          const specialPayload = { code: '123456', path: 'a\\b\\c', note: 'quote "hi" \\end\\' };
          await runInTransaction(async (tx) => {
            const db = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main', tx });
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

              const created = await repo.create({
                data: { dataId: specialDataId, data: specialPayload, ttlMs: 60_000 },
                tx
              });
              expect(created.dataId).toBe(specialDataId);
              expect(created.data).toEqual(specialPayload);

              const matched = await repo.findActiveByDataId({
                dataId: specialDataId,
                match: { path: { op: 'eq', value: 'a\\b\\c' } },
                tx
              });
              expect(matched?.data).toEqual(specialPayload);

              const updatedPayload = { ...specialPayload, attempts: 0, note: 'upd "q" \\\\' };
              expect(
                await repo.updateIfActive({
                  data: { dataId: specialDataId, data: updatedPayload, ttlMs: 60_000 },
                  tx
                })
              ).toEqual({ matchedCount: 1, modifiedCount: 1 });

              const inc = await repo.incrementActiveAttempts({
                data: { dataId: specialDataId, maxAttempts: 3 },
                tx
              });
              expect(inc?.data).toEqual({ ...updatedPayload, attempts: 1 });

              const upsertedPayload = { ...specialPayload, stage: 'upsert"\\1' };
              const upserted = await repo.upsert({
                data: { dataId: specialDataId, data: upsertedPayload, ttlMs: 60_000 },
                tx
              });
              expect(upserted.data).toEqual(upsertedPayload);

              await sql`UPDATE \`tmp_datas\` SET \`expire_at\` = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 5 SECOND) WHERE \`_id\` = ${created._id}`.execute(
                db
              );
              const recreatedPayload = { ...specialPayload, stage: 'recreate"\\2' };
              const recreated = await repo.createIfInactive({
                data: { dataId: specialDataId, data: recreatedPayload, ttlMs: 60_000 },
                tx
              });
              expect(recreated?.data).toEqual(recreatedPayload);

              expect(
                await repo.deleteActiveByDataId({
                  dataId: specialDataId,
                  match: { stage: { op: 'eq', value: 'recreate"\\2' } },
                  tx
                })
              ).toBe(1);
              expect(await repo.findActiveByDataId({ dataId: specialDataId, tx })).toBeNull();
            } finally {
              await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(db);
            }
          });
        });

        it('bounds non-tx deleteByDataIdPrefix to 500 rows per statement while keeping sibling prefixes intact', async () => {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const futureExpireAt = new Date(now.getTime() + 600_000);
          const prefix = 'bounded-prefix--team-a--';
          const siblingPrefix = 'bounded-prefix--team-b--';
          const rows = [
            ...Array.from({ length: 550 }, (_, i) => ({
              _id: createEntityId(),
              data_id: Buffer.from(`${prefix}${i}`, 'utf8'),
              data: JSON.stringify({ i }),
              expire_at: futureExpireAt
            })),
            ...Array.from({ length: 3 }, (_, i) => ({
              _id: createEntityId(),
              data_id: Buffer.from(`${siblingPrefix}${i}`, 'utf8'),
              data: JSON.stringify({ i }),
              expire_at: futureExpireAt
            }))
          ];
          for (let offset = 0; offset < rows.length; offset += 250) {
            await obDb
              .insertInto(TmpDataTableName)
              .values(rows.slice(offset, offset + 250))
              .execute();
          }

          const captured = await createOceanBaseExplainCapture<TmpDataDatabase>({
            executor: obDb,
            repoToken: TmpDataRepoToken
          }).captureNonTx(async () => {
            expect(await repo.deleteByDataIdPrefix({ prefix })).toBe(550);
          });
          const deleteQueries = captured.filter((q) => q.sql.startsWith('delete from `tmp_datas`'));
          expect(deleteQueries).toHaveLength(2);
          for (const q of deleteQueries) {
            expect(q.sql).toMatch(/limit \?$/i);
            expect(q.parameters.at(-1)).toBe(500);
          }
          expect(await repo.findActiveByDataId({ dataId: `${siblingPrefix}0` })).not.toBeNull();
          expect(await repo.findActiveByDataId({ dataId: `${prefix}0` })).toBeNull();
        }, 60_000);

        it('rolls back permission write and all 1,201 cached rows when in-tx deleteByDataIdPrefix exceeds budget, then clears and retries cleanly', async () => {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const futureExpireAt = new Date(now.getTime() + 600_000);
          const teamA = createEntityId();
          const teamB = createEntityId();
          const memberId = createEntityId();
          const modelId = createEntityId();
          const prefixA = `my_models--${teamA}--`;
          const prefixB = `my_models--${teamB}--`;
          const budget = 1_000;

          await sql.raw(RESOURCE_PERMISSION_OCEANBASE_DDL).execute(obDb);
          try {
            const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);
            await runInTransaction(
              (tx) =>
                resourcePermissionRepo.replaceResource({
                  teamId: teamA,
                  resourceType: PerResourceTypeEnum.model,
                  resourceId: modelId,
                  collaborators: [{ tmbId: memberId, permission: ReadRoleVal }],
                  tx
                }),
              { repos: [ResourcePermissionRepoToken] }
            );

            const rows = [
              ...Array.from({ length: 1_201 }, (_, i) => ({
                _id: createEntityId(),
                data_id: Buffer.from(`${prefixA}member-${i}`, 'utf8'),
                data: JSON.stringify({ modelIds: [modelId] }),
                expire_at: futureExpireAt
              })),
              ...Array.from({ length: 5 }, (_, i) => ({
                _id: createEntityId(),
                data_id: Buffer.from(`${prefixB}member-${i}`, 'utf8'),
                data: JSON.stringify({ modelIds: [modelId] }),
                expire_at: futureExpireAt
              }))
            ];
            for (let offset = 0; offset < rows.length; offset += 250) {
              await obDb
                .insertInto(TmpDataTableName)
                .values(rows.slice(offset, offset + 250))
                .execute();
            }

            const countByPrefix = async (prefix: string) => {
              const escaped = prefix.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
              const res = await sql<{ cnt: string }>`SELECT COUNT(*) AS cnt FROM ${sql.table(
                TmpDataTableName
              )} WHERE \`data_id\` LIKE ${Buffer.from(`${escaped}%`, 'utf8')} ESCAPE '!'`.execute(
                obDb
              );
              return Number(res.rows[0]?.cnt ?? 0);
            };

            const explainCapture = createOceanBaseExplainCapture<TmpDataDatabase>({
              executor: obDb,
              repoToken: TmpDataRepoToken
            });
            let captured: CompiledQuery[] = [];
            await expect(
              runInTransaction(
                async (tx) => {
                  const txDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main', tx });
                  const executeSpy = vi.spyOn(txDb.getExecutor(), 'executeQuery');
                  captured = [];
                  try {
                    await resourcePermissionRepo.replaceResource({
                      teamId: teamA,
                      resourceType: PerResourceTypeEnum.model,
                      resourceId: modelId,
                      collaborators: [],
                      tx
                    });
                    await repo.deleteByDataIdPrefix({ prefix: prefixA, maxRows: budget, tx });
                  } finally {
                    for (const call of executeSpy.mock.calls) {
                      if (call[0] !== undefined) {
                        captured.push(call[0]);
                      }
                    }
                    executeSpy.mockRestore();
                  }
                },
                { repos: [ResourcePermissionRepoToken, TmpDataRepoToken] }
              )
            ).rejects.toSatisfy(
              (error: unknown) =>
                error instanceof DbBoundedDeleteBudgetError &&
                error instanceof DbError &&
                error.code === 'DB_OPERATION_FAILED' &&
                error.maxRows === budget
            );

            const deleteQueries = captured.filter((q) =>
              q.sql.startsWith('delete from `tmp_datas`')
            );
            expect(deleteQueries.map((q) => q.parameters.at(-1))).toEqual([500, 500, 1]);

            const plans = await explainCapture.explainQueries(deleteQueries);
            for (const entry of plans) {
              expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
              expect(entry.plan).toContain('fg_tmp_datas_data_id_prefix');
            }

            // 超限后权限写入与 1,001 条已删缓存必须共同回滚，另一团队 5 条缓存保持不变。
            expect(await countByPrefix(prefixA)).toBe(1_201);
            expect(await countByPrefix(prefixB)).toBe(5);
            expect(
              await resourcePermissionRepo.findByResource({
                teamId: teamA,
                resourceType: PerResourceTypeEnum.model,
                resourceId: modelId
              })
            ).toEqual([
              expect.objectContaining({
                teamId: teamA,
                resourceType: PerResourceTypeEnum.model,
                resourceId: modelId,
                tmbId: memberId,
                permission: ReadRoleVal
              })
            ]);

            // 事务外分批清理完成后重试，权限变更与缓存清理原子成功。
            expect(await repo.deleteByDataIdPrefix({ prefix: prefixA })).toBe(1_201);
            expect(await countByPrefix(prefixA)).toBe(0);
            expect(await countByPrefix(prefixB)).toBe(5);

            await runInTransaction(
              async (tx) => {
                await resourcePermissionRepo.replaceResource({
                  teamId: teamA,
                  resourceType: PerResourceTypeEnum.model,
                  resourceId: modelId,
                  collaborators: [],
                  tx
                });
                await repo.deleteByDataIdPrefix({ prefix: prefixA, maxRows: budget, tx });
              },
              { repos: [ResourcePermissionRepoToken, TmpDataRepoToken] }
            );
            expect(
              await resourcePermissionRepo.findByResource({
                teamId: teamA,
                resourceType: PerResourceTypeEnum.model,
                resourceId: modelId
              })
            ).toEqual([]);
            expect(await countByPrefix(prefixA)).toBe(0);
            expect(await countByPrefix(prefixB)).toBe(5);
          } finally {
            await sql`DROP TABLE IF EXISTS ${sql.table(ResourcePermissionTableName)}`.execute(obDb);
          }
        }, 60_000);

        it('executes utcTimestampOffsetExpr at MAX_UTC_TIMESTAMP_OFFSET_MS, fractional ms, and carry boundaries on real OceanBase/SeekDB', async () => {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          const res = await sql<{
            now_utc: Date;
            add_max: Date | null;
            sub_max: Date | null;
            add_frac: Date | null;
            add_carry_day: Date | null;
          }>`SELECT
            UTC_TIMESTAMP(3) AS now_utc,
            ${utcTimestampOffsetExpr(MAX_UTC_TIMESTAMP_OFFSET_MS, 'add')} AS add_max,
            ${utcTimestampOffsetExpr(MAX_UTC_TIMESTAMP_OFFSET_MS, 'sub')} AS sub_max,
            ${utcTimestampOffsetExpr(MAX_UTC_TIMESTAMP_OFFSET_MS - 0.5, 'add')} AS add_frac,
            ${utcTimestampOffsetExpr(86_399_999.9996, 'add')} AS add_carry_day`.execute(obDb);
          const row = res.rows[0];
          expect(row?.add_max).toBeInstanceOf(Date);
          expect(row?.sub_max).toBeInstanceOf(Date);
          expect(row?.add_frac).toBeInstanceOf(Date);
          expect(row?.add_carry_day).toBeInstanceOf(Date);
          const nowMs = row!.now_utc.getTime();
          expect(
            Math.abs(row!.add_max!.getTime() - (nowMs + MAX_UTC_TIMESTAMP_OFFSET_MS))
          ).toBeLessThan(5_000);
          expect(
            Math.abs(row!.sub_max!.getTime() - (nowMs - MAX_UTC_TIMESTAMP_OFFSET_MS))
          ).toBeLessThan(5_000);
          expect(
            Math.abs(row!.add_frac!.getTime() - (nowMs + MAX_UTC_TIMESTAMP_OFFSET_MS))
          ).toBeLessThan(5_000);
          expect(Math.abs(row!.add_carry_day!.getTime() - (nowMs + 86_400_000))).toBeLessThan(
            5_000
          );
        });
      }

      it('enforces shared MAX_UTC_TIMESTAMP_OFFSET_MS TTL boundary identically across MongoDB and OceanBase', async () => {
        const maxDataId = 'ttl-boundary-max-ok';
        const inactiveDataId = 'ttl-boundary-max-inactive';
        const serverBefore = await getBackendServerNow(ctx);
        const created = await repo.create({
          data: { dataId: maxDataId, data: { v: 1 }, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
        });
        expect(created.expireAt).toBeInstanceOf(Date);
        expect(created.expireAt.getTime()).toBeGreaterThanOrEqual(
          serverBefore.getTime() + MAX_UTC_TIMESTAMP_OFFSET_MS - 5_000
        );
        expect(await repo.findActiveByDataId({ dataId: maxDataId })).toMatchObject({
          _id: created._id,
          dataId: maxDataId,
          data: { v: 1 }
        });

        const upserted = await repo.upsert({
          data: { dataId: maxDataId, data: { v: 2 }, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
        });
        expect(upserted.data).toEqual({ v: 2 });
        expect(
          await repo.updateIfActive({
            data: { dataId: maxDataId, data: { v: 3 }, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
          })
        ).toMatchObject({ matchedCount: 1 });
        expect(
          await repo.createIfInactive({
            data: { dataId: inactiveDataId, data: { v: 4 }, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS }
          })
        ).toMatchObject({ dataId: inactiveDataId, data: { v: 4 } });

        expect(await repo.deleteActiveByDataId({ dataId: maxDataId })).toBe(1);
        expect(await repo.deleteActiveByDataId({ dataId: inactiveDataId })).toBe(1);

        const rejectedDataId = 'ttl-overflow-dead-row';
        for (const invalidTtlMs of [MAX_UTC_TIMESTAMP_OFFSET_MS + 1, 1e15]) {
          await expect(
            repo.create({ data: { dataId: rejectedDataId, data: { v: 1 }, ttlMs: invalidTtlMs } })
          ).rejects.toBeInstanceOf(RangeError);
          await expect(
            repo.createIfInactive({
              data: { dataId: rejectedDataId, data: { v: 1 }, ttlMs: invalidTtlMs }
            })
          ).rejects.toBeInstanceOf(RangeError);
          await expect(
            repo.upsert({ data: { dataId: rejectedDataId, data: { v: 1 }, ttlMs: invalidTtlMs } })
          ).rejects.toBeInstanceOf(RangeError);
          await expect(
            repo.updateIfActive({
              data: { dataId: rejectedDataId, data: { v: 1 }, ttlMs: invalidTtlMs }
            })
          ).rejects.toBeInstanceOf(RangeError);
        }

        expect(await repo.findActiveByDataId({ dataId: rejectedDataId })).toBeNull();
        if (ctx.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<TmpDataDatabase>({ datasource: 'main' });
          const row = await obDb
            .selectFrom(TmpDataTableName)
            .select(['_id', 'expire_at'])
            .where('data_id', '=', Buffer.from(rejectedDataId, 'utf8'))
            .executeTakeFirst();
          expect(row).toBeUndefined();
        } else {
          const boundModel = getDbRuntime().bindMongoModel<TmpDataMongoDoc, Model<TmpDataMongoDoc>>(
            tmpDataMongoCollection
          );
          const doc = await boundModel.findOne({ dataId: rejectedDataId }).lean();
          expect(doc).toBeNull();
        }
      });
    });
  }
});
