import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/base';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { TmpDataReadSchema } from '@fastgpt/dal/db/repos/tmpData/repo.type';
import {
  TmpDataCollectionName,
  tmpDataMongoCollection,
  type TmpDataMongoDoc
} from '../../../../db/repos/tmpData/mongo/schema';

describe('TmpDataRepository Phase 1A topology & schema guards', () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('keeps repo.type.ts completely DB-agnostic with zero driver or Mongo operator leaks', async () => {
    const repoTypePath = resolve(process.cwd(), 'db/repos/tmpData/repo.type.ts');
    const source = await readFile(repoTypePath, 'utf8');

    expect(source).not.toMatch(/from ['"](mongodb|mongoose|kysely)/);
    expect(source).not.toMatch(/mongo\/|oceanbase\//);
    expect(source).not.toMatch(/\$exists|\$regex|\$set|\$inc|\$gt|\$lte|\$in/);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(TmpDataRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.create({
            data: { dataId: 'failclosed:create', data: { ok: true }, ttlMs: 60_000 }
          }),
        () =>
          repo.createIfInactive({
            data: { dataId: 'failclosed:createIfInactive', data: { ok: true }, ttlMs: 60_000 }
          }),
        () =>
          repo.upsert({
            data: { dataId: 'failclosed:upsert', data: { ok: true }, ttlMs: 60_000 }
          }),
        () =>
          repo.updateIfActive({
            data: { dataId: 'failclosed:updateIfActive', data: { ok: true }, ttlMs: 60_000 }
          }),
        () => repo.findActiveByDataId({ dataId: 'failclosed:findActiveByDataId' }),
        () => repo.findActiveDataIds({ dataIds: ['failclosed:findActiveDataIds'] }),
        () => repo.deleteActiveByDataId({ dataId: 'failclosed:deleteActiveByDataId' }),
        () => repo.deleteByDataIdPrefix({ prefix: 'failclosed:' }),
        () =>
          repo.incrementActiveAttempts({
            data: { dataId: 'failclosed:inc', maxAttempts: 3 }
          })
      ]
    });
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects foreign DbSessions', async () => {
    const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [tmpDataMongoCollection],
      oceanBaseTransactionRunner: obTxRunner
    });

    const model = getDbRuntime('mongo').bindMongoModel<TmpDataMongoDoc, Model<TmpDataMongoDoc>>(
      tmpDataMongoCollection
    );
    const rawSession = await model.db.startSession();

    try {
      const repo = injectRepo(TmpDataRepoToken);

      await runInTransaction(
        async (tx) => {
          expect(tx.dialect).toBe('mongo');
          const created = await repo.createIfInactive({
            data: { dataId: 'hybrid:tx:1', data: { step: 1 }, ttlMs: 60_000 },
            tx
          });
          expect(created?.data).toEqual({ step: 1 });
        },
        {
          repos: [TmpDataRepoToken]
        }
      );

      expect(obTxRunner).not.toHaveBeenCalled();
      const loaded = await repo.findActiveByDataId({ dataId: 'hybrid:tx:1' });
      expect(loaded?.data).toEqual({ step: 1 });

      const foreignObTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: { engine: 'oceanbase-mock' }
      }).session;
      await expect(repo.findActiveByDataId({ dataId: '', tx: foreignObTx })).rejects.toThrow(
        /dialect mismatch/i
      );

      const foreignLogTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: rawSession
      }).session;
      await expect(repo.deleteByDataIdPrefix({ prefix: '', tx: foreignLogTx })).rejects.toThrow(
        /datasource mismatch/i
      );

      const disposedManaged = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: rawSession
      });
      disposedManaged.dispose('aborted');
      await expect(
        repo.findActiveByDataId({ dataId: '', tx: disposedManaged.session })
      ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
    } finally {
      await rawSession.endSession();
      await harness.close();
    }
  });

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

describe('TmpDataRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables 与 oceanBaseDdls
  const backends = createContractBackends({
    mongoCollections: [tmpDataMongoCollection]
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
        const model = getDbRuntime('mongo').bindMongoModel<TmpDataMongoDoc, Model<TmpDataMongoDoc>>(
          tmpDataMongoCollection
        );
        const rawSession = await model.db.startSession();

        try {
          const wrongDatasourceTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'log',
            nativeTx: rawSession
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

          const oceanBaseTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: { engine: 'oceanbase-mock' }
          }).session;
          await expect(
            repo.create({ data: { dataId: 'txguard', ttlMs: 60_000 }, tx: oceanBaseTx })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.findActiveByDataId({ dataId: '', tx: oceanBaseTx, useReadReplica: true })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(
            repo.findActiveDataIds({ dataIds: [], tx: oceanBaseTx, useReadReplica: true })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(repo.deleteActiveByDataId({ dataId: '', tx: oceanBaseTx })).rejects.toThrow(
            /dialect mismatch/i
          );
          await expect(repo.deleteByDataIdPrefix({ prefix: '', tx: oceanBaseTx })).rejects.toThrow(
            /dialect mismatch/i
          );

          const unregisteredManaged = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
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
          await rawSession.endSession();
        }
      });

      it('creates, normalizes reads, and maps dataId and primary-key E11000 conflicts consistently', async () => {
        const beforeServerNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
        const explicitId = createEntityId();

        const created = await repo.create({
          data: {
            _id: explicitId,
            dataId: 'create:1',
            data: { code: '123456' },
            ttlMs: 60_000
          }
        });
        const afterServerNow = await getCurrentMongoServerTime(tmpDataMongoCollection);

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
        expect(isMongoUniqueConflictOnFields({ error: dataIdErr, fields: ['dataId'] })).toBe(true);
        expect(isMongoUniqueConflictOnFields({ error: dataIdErr, fields: ['_id'] })).toBe(false);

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
        expect((pkErr as DbUniqueConflictError).constraint).not.toBe('dataId_1');
        expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['_id'] })).toBe(true);
        expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['dataId'] })).toBe(false);
      });

      it('computes expireAt via MongoDB server clock even when application clock lags behind', async () => {
        const serverNowBefore = await getCurrentMongoServerTime(tmpDataMongoCollection);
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
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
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

        // Expired record must be replaced outside transaction
        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'inactive:2',
            data: { v: 'stale' },
            expireAt: expired
          }
        });
        const replaced = await repo.createIfInactive({
          data: { dataId: 'inactive:2', data: { v: 'fresh' }, ttlMs: 60_000 }
        });
        expect(replaced?.data).toEqual({ v: 'fresh' });
        expect((await repo.findActiveByDataId({ dataId: 'inactive:2' }))?.data).toEqual({
          v: 'fresh'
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
        expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['_id'] })).toBe(true);
        expect(isMongoUniqueConflictOnFields({ error: pkErr, fields: ['dataId'] })).toBe(false);
      });

      it('guards createIfInactive inside active replica-set transactions without E11000 transaction poisoning', async () => {
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
        const expired = new Date(serverNow.getTime() - 10_000);

        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'tx:inactive:expired',
            data: { old: true },
            expireAt: expired
          }
        });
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
              data: { dataId: 'tx:inactive:expired', data: { newVal: true }, ttlMs: 60_000 },
              tx
            });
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

        // Active tx concurrent dataId unique conflict maps to DbTransactionConflictError so runInTransaction retries cleanly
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

        // Active tx probe encountering a corrupted expireAt maps to DbRecordCorruptedError via this.parseRow
        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'tx:inactive:corrupted-probe',
            data: { bad: true },
            expireAt: 'not-a-date'
          }
        });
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
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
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
        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'wechat:login:expired',
            data: null,
            expireAt: expired
          }
        });
        const expiredUpdate = await repo.updateIfActive({
          data: { dataId: 'wechat:login:expired', data: { openId: 'wx-open-2' }, ttlMs: 120_000 }
        });
        expect(expiredUpdate).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(await repo.findActiveByDataId({ dataId: 'wechat:login:expired' })).toBeNull();
      });

      it('enforces safe match filters, findActiveDataIds limits, and deleteActiveByDataId', async () => {
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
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
        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'code:expired:1',
            data: { code: '333333' },
            expireAt: expired
          }
        });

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
            match: { constructor: { op: 'eq', value: 'x' } }
          })
        ).rejects.toThrow(ZodError);
        await expect(
          repo.findActiveByDataId({
            dataId: 'code:active:1',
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

      it('atomically enforces maxAttempts in incrementActiveAttempts under concurrency', async () => {
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);
        const expired = new Date(serverNow.getTime() - 10_000);

        const active = await repo.upsert({
          data: {
            dataId: 'puzzle:login:ch-1',
            data: { targetX: 42, attempts: 0 },
            ttlMs: 60_000
          }
        });
        await ctx.insertRawRow({
          table: TmpDataCollectionName,
          row: {
            _id: new Types.ObjectId(),
            dataId: 'puzzle:login:expired',
            data: { targetX: 42, attempts: 0 },
            expireAt: expired
          }
        });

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

      it('uses indexed IXSCAN plans with explicit projections and avoids COLLSCAN on active and prefix queries', async () => {
        const serverNow = await getCurrentMongoServerTime(tmpDataMongoCollection);

        for (let i = 0; i < 8; i++) {
          await repo.upsert({
            data: {
              dataId: `my_models--team-a--member-${i}`,
              data: { teamId: 'team-a', tmbId: `member-${i}` },
              ttlMs: 60_000
            }
          });
        }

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

        // Verify left-anchored prefix query (used by deleteByDataIdPrefix) hits dataId_1 IXSCAN
        const { explain: prefixExplain } = await captureAndExplainMongoQuery({
          model,
          method: 'deleteMany',
          run: () => repo.deleteByDataIdPrefix({ prefix: 'my_models--team-a--' })
        });
        expect(prefixExplain.hasCollscan).toBe(false);
        expect(prefixExplain.usesIndex('dataId_1')).toBe(true);

        // Verify TTL index expireAt_-1 supports range scans
        const ttlPlan = inspectMongoExplainResult(
          await model.collection.find({ expireAt: { $lte: serverNow } }).explain('executionStats')
        );
        expect(ttlPlan.hasCollscan).toBe(false);
        expect(ttlPlan.usesIndex('expireAt_-1')).toBe(true);
      });
    });
  }
});
