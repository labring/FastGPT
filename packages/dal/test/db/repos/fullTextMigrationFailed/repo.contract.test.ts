import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { FullTextMigrationFailedRepoToken } from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo';
import { FullTextMigrationFailedDomainReadSchema } from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo.type';
import {
  FullTextMigrationFailedCollectionName,
  fullTextMigrationFailedMongoCollection,
  type FullTextMigrationFailedMongoDoc
} from '../../../../db/repos/fullTextMigrationFailed/mongo/schema';

describe('FullTextMigrationFailedRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen legacy pluralized collection and index definition', () => {
    expect(FullTextMigrationFailedCollectionName).toBe('full_text_migration_faileds');
    expect(fullTextMigrationFailedMongoCollection.datasource).toBe('main');
    expect(
      fullTextMigrationFailedMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique
      }))
    ).toEqual([
      {
        key: { migrationId: 1, dataId: 1 },
        name: 'migrationId_1_dataId_1',
        unique: true
      }
    ]);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(FullTextMigrationFailedRepoToken);
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.listByMigrationId({ migrationId: 'mig-1' }),
        () =>
          repo.upsertMany({
            items: [{ migrationId: 'mig-1', dataId: '1', error: 'fail' }]
          }),
        () => repo.deleteByDataIds({ migrationId: 'mig-1', dataIds: ['1'] })
      ],
      expectedMessagePattern: /FullTextMigrationFailedRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [fullTextMigrationFailedMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('rejects non-Date persisted createdAt in read schema while normalizing legacy nullish fields', () => {
    const id = createEntityId();
    expect(
      FullTextMigrationFailedDomainReadSchema.parse({
        _id: id,
        migrationId: 'mig-1',
        dataId: '1',
        error: null,
        createdAt: null
      })
    ).toEqual({
      _id: id,
      migrationId: 'mig-1',
      dataId: '1',
      error: undefined,
      createdAt: undefined
    });

    for (const invalidDate of [
      '',
      '2026-12-01T00:00:00.000Z',
      0,
      1700000000000,
      new Date(Number.NaN)
    ]) {
      expect(
        FullTextMigrationFailedDomainReadSchema.safeParse({
          _id: id,
          migrationId: 'mig-1',
          dataId: '1',
          createdAt: invalidDate
        }).success
      ).toBe(false);
    }
  });
});

describe('FullTextMigrationFailedRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [fullTextMigrationFailedMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(FullTextMigrationFailedRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports batch idempotent upsertMany preserving _id, ordered:false chunking, intra-batch dedup, list, and deleteByDataIds', async () => {
        const model = getDbRuntime().bindMongoModel<
          FullTextMigrationFailedMongoDoc,
          Model<FullTextMigrationFailedMongoDoc>
        >(fullTextMigrationFailedMongoCollection);

        const t1 = new Date('2026-12-01T08:00:00.000Z');
        const t2 = new Date('2026-12-01T08:10:00.000Z');

        // 空入参短路
        await repo.upsertMany({ items: [] });
        expect(await repo.listByMigrationId({ migrationId: '' })).toEqual([]);
        expect(await repo.listByMigrationId({ migrationId: 'missing' })).toEqual([]);
        expect(await repo.deleteByDataIds({ migrationId: '', dataIds: ['1'] })).toBe(0);
        expect(await repo.deleteByDataIds({ migrationId: 'mig-1', dataIds: ['', ''] })).toBe(0);

        // 1. 首次批量写入 + 同批内重复 (migrationId, dataId) 后者覆盖前者
        await repo.upsertMany({
          items: [
            { migrationId: 'mig-1', dataId: '20', error: 'err-20', createdAt: t1 },
            { migrationId: 'mig-1', dataId: '10', error: 'err-10-old', createdAt: t1 },
            { migrationId: 'mig-1', dataId: '10', error: 'err-10-latest', createdAt: t1 },
            { migrationId: 'mig-2', dataId: '10', error: 'other-mig', createdAt: t1 }
          ]
        });

        const firstRaw = await model.collection.findOne({ migrationId: 'mig-1', dataId: '10' });
        expect(firstRaw?._id).toBeInstanceOf(Types.ObjectId);

        const listed1 = await repo.listByMigrationId({
          migrationId: 'mig-1',
          useReadReplica: true
        });
        expect(listed1.map((row) => ({ dataId: row.dataId, error: row.error }))).toEqual([
          { dataId: '10', error: 'err-10-latest' },
          { dataId: '20', error: 'err-20' }
        ]);

        // 2. 幂等重写入更新 error/createdAt 且保留原有 _id
        await repo.upsertMany({
          items: [{ migrationId: 'mig-1', dataId: '10', error: 'err-10-retry', createdAt: t2 }]
        });
        const secondRaw = await model.collection.findOne({ migrationId: 'mig-1', dataId: '10' });
        expect(secondRaw?._id).toEqual(firstRaw?._id);
        expect(secondRaw?.error).toBe('err-10-retry');
        expect(secondRaw?.createdAt).toEqual(t2);

        // 3. 批量分片与 ordered:false 验证（520 条只需 2 次 bulkWrite 往返而非 520 次串行）
        const bulkSpy = vi.spyOn(model, 'bulkWrite');
        try {
          const largeBatch = Array.from({ length: 520 }, (_, idx) => ({
            migrationId: 'mig-bulk',
            dataId: String(idx).padStart(4, '0'),
            error: `err-${idx}`,
            createdAt: t1
          }));
          await repo.upsertMany({ items: largeBatch });
          expect(bulkSpy).toHaveBeenCalledTimes(2);
          for (const call of bulkSpy.mock.calls) {
            expect(call[1]).toMatchObject({ ordered: false });
          }
        } finally {
          bulkSpy.mockRestore();
        }
        expect(await repo.listByMigrationId({ migrationId: 'mig-bulk' })).toHaveLength(520);

        // 4. 按 { migrationId, dataIds } 批量删除（单元素/多元素去重）且隔离其他迁移
        expect(
          await repo.deleteByDataIds({
            migrationId: 'mig-1',
            dataIds: ['10', '10', '', 'missing']
          })
        ).toBe(1);
        expect(
          (await repo.listByMigrationId({ migrationId: 'mig-1' })).map((r) => r.dataId)
        ).toEqual(['20']);
        expect(
          (await repo.listByMigrationId({ migrationId: 'mig-2' })).map((r) => r.dataId)
        ).toEqual(['10']);
      });

      it('validates all write items atomically before bulkWrite and handles concurrent upsert races vs active-tx conflict vs secondary key conflict', async () => {
        const model = getDbRuntime().bindMongoModel<
          FullTextMigrationFailedMongoDoc,
          Model<FullTextMigrationFailedMongoDoc>
        >(fullTextMigrationFailedMongoCollection);

        // 第二条非法时整批拒绝，第一条不得部分落库
        await expect(
          repo.upsertMany({
            items: [
              { migrationId: 'mig-atomic', dataId: '1', error: 'ok' },
              { migrationId: 'mig-atomic', dataId: '', error: 'bad' }
            ]
          })
        ).rejects.toThrow();
        expect(await repo.listByMigrationId({ migrationId: 'mig-atomic' })).toEqual([]);

        // 1. 触发真实 MongoDB bulkWrite (migrationId, dataId) E11000（含未转义双引号，writeErrors[].err 无 keyPattern，仅带索引名）：
        //    非事务路径收敛重试并成功落库，活跃事务内转抛可重试 DbTransactionConflictError
        const seededId = new Types.ObjectId();
        const quotedDataId = 'data-"12"-inch';
        await ctx.insertRawRow({
          table: FullTextMigrationFailedCollectionName,
          row: {
            _id: seededId,
            migrationId: 'mig-dup',
            dataId: quotedDataId,
            error: 'seed'
          }
        });
        let realBusinessBulkDupError: unknown;
        try {
          await model.bulkWrite(
            [
              {
                insertOne: {
                  document: {
                    _id: new Types.ObjectId(),
                    migrationId: 'mig-dup',
                    dataId: quotedDataId,
                    error: 'dup'
                  }
                }
              }
            ],
            { ordered: false }
          );
        } catch (err) {
          realBusinessBulkDupError = err;
        }
        expect(isDbUniqueConflictError(realBusinessBulkDupError)).toBe(true);

        const retrySpy = vi
          .spyOn(model, 'bulkWrite')
          .mockRejectedValueOnce(realBusinessBulkDupError);
        try {
          await repo.upsertMany({
            items: [{ migrationId: 'mig-dup', dataId: '2', error: 'recovered-after-race' }]
          });
          expect(retrySpy).toHaveBeenCalledTimes(2);
        } finally {
          retrySpy.mockRestore();
        }
        expect(
          (await repo.listByMigrationId({ migrationId: 'mig-dup' })).map((item) => item.dataId)
        ).toEqual(['2', quotedDataId]);

        const txSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValue(realBusinessBulkDupError);
        try {
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.upsertMany({
                  items: [{ migrationId: 'mig-dup', dataId: '3', error: 'tx-conflict' }],
                  tx
                });
              },
              { maxConflictRetries: 0 }
            )
          ).rejects.toBeInstanceOf(DbTransactionConflictError);
        } finally {
          txSpy.mockRestore();
        }

        // 2. 触发真实 MongoDB bulkWrite `_id_` 重复键（无 keyPattern）：非事务与活跃事务均必须映射为 DbUniqueConflictError，不得重试或转事务冲突
        let realIdBulkDupError: unknown;
        try {
          await model.bulkWrite(
            [
              {
                insertOne: {
                  document: {
                    _id: seededId,
                    migrationId: 'mig-other',
                    dataId: 'other-id',
                    error: 'pk-dup'
                  }
                }
              }
            ],
            { ordered: false }
          );
        } catch (err) {
          realIdBulkDupError = err;
        }
        expect(isDbUniqueConflictError(realIdBulkDupError)).toBe(true);

        const idSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realIdBulkDupError);
        try {
          await expect(
            repo.upsertMany({
              items: [{ migrationId: 'mig-dup', dataId: '4', error: 'id-conflict' }]
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          expect(idSpy).toHaveBeenCalledTimes(1);
        } finally {
          idSpy.mockRestore();
        }

        const idTxSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realIdBulkDupError);
        try {
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.upsertMany({
                  items: [{ migrationId: 'mig-dup', dataId: '5', error: 'id-tx-conflict' }],
                  tx
                });
              },
              { maxConflictRetries: 0 }
            )
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          expect(idTxSpy).toHaveBeenCalledTimes(1);
        } finally {
          idTxSpy.mockRestore();
        }

        // 4. >500 条 deleteByDataIds 自动分片删除
        const manyDataIds = Array.from({ length: 520 }, (_, i) => `chunk-del-${i}`);
        await repo.upsertMany({
          items: manyDataIds.map((dataId) => ({
            migrationId: 'mig-chunk-del',
            dataId,
            error: 'err'
          }))
        });
        expect(
          await repo.deleteByDataIds({ migrationId: 'mig-chunk-del', dataIds: manyDataIds })
        ).toBe(520);
        expect(await repo.listByMigrationId({ migrationId: 'mig-chunk-del' })).toEqual([]);
      });

      it('normalizes legacy nullish rows and warns-and-skips corrupted rows in listByMigrationId', async () => {
        const validId = createEntityId();
        const t1 = new Date('2026-12-01T10:00:00.000Z');
        await ctx.insertRawRow({
          table: FullTextMigrationFailedCollectionName,
          row: {
            _id: new Types.ObjectId(validId),
            migrationId: 'mig-list-compat',
            dataId: '10',
            error: null,
            createdAt: null
          }
        });
        await ctx.insertRawRow({
          table: FullTextMigrationFailedCollectionName,
          row: {
            _id: new Types.ObjectId(),
            migrationId: 'mig-list-compat',
            dataId: '20',
            error: 'valid err',
            createdAt: t1
          }
        });
        // 损坏记录：createdAt 为字符串
        await ctx.insertRawRow({
          table: FullTextMigrationFailedCollectionName,
          row: {
            _id: new Types.ObjectId(),
            migrationId: 'mig-list-compat',
            dataId: '30',
            error: 'bad date',
            createdAt: '2026-12-01T10:00:00.000Z'
          }
        });

        const rows = await repo.listByMigrationId({ migrationId: 'mig-list-compat' });
        expect(rows).toEqual([
          {
            _id: validId,
            migrationId: 'mig-list-compat',
            dataId: '10',
            error: undefined,
            createdAt: undefined
          },
          {
            _id: expect.any(String),
            migrationId: 'mig-list-compat',
            dataId: '20',
            error: 'valid err',
            createdAt: t1
          }
        ]);
      });

      it('commits with afterCommit, supports ordinary ClientSession, and rolls back on transaction error', async () => {
        const model = getDbRuntime().bindMongoModel<
          FullTextMigrationFailedMongoDoc,
          Model<FullTextMigrationFailedMongoDoc>
        >(fullTextMigrationFailedMongoCollection);
        const events: string[] = [];

        const plainSession = await model.db.startSession();
        try {
          const { session: managedPlain } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: plainSession
          });
          await repo.upsertMany({
            items: [{ migrationId: 'mig-plain', dataId: '1', error: 'plain-err' }],
            tx: managedPlain
          });
          expect(
            (await repo.listByMigrationId({ migrationId: 'mig-plain', tx: managedPlain })).map(
              (r) => r.dataId
            )
          ).toEqual(['1']);
        } finally {
          await plainSession.endSession();
        }

        await runInTransaction(async (tx) => {
          await repo.upsertMany({
            items: [
              { migrationId: 'mig-tx', dataId: '1', error: 'e1' },
              { migrationId: 'mig-tx', dataId: '2', error: 'e2' }
            ],
            tx
          });
          expect(
            (
              await repo.listByMigrationId({
                migrationId: 'mig-tx',
                tx,
                useReadReplica: true
              })
            ).map((r) => r.dataId)
          ).toEqual(['1', '2']);
          expect(await repo.deleteByDataIds({ migrationId: 'mig-tx', dataIds: ['1'], tx })).toBe(1);
          tx.afterCommit(() => {
            events.push('committed:mig-tx');
          });
        });
        expect(events).toEqual(['committed:mig-tx']);
        expect(
          (await repo.listByMigrationId({ migrationId: 'mig-tx' })).map((r) => r.dataId)
        ).toEqual(['2']);

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertMany({
              items: [{ migrationId: 'mig-tx', dataId: '3', error: 'rollback-me' }],
              tx
            });
            await repo.deleteByDataIds({ migrationId: 'mig-tx', dataIds: ['2'], tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated failed tx rollback');
          })
        ).rejects.toThrow('simulated failed tx rollback');
        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          (await repo.listByMigrationId({ migrationId: 'mig-tx' })).map((r) => r.dataId)
        ).toEqual(['2']);
      });
    });
  }
});

describe('FullTextMigrationFailedRepository legacy upgrade indexes, explain plans & OceanBase hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy full_text_migration_faileds index in place without drift, reads/clears legacy model rows, and hits migrationId_1_dataId_1 without SORT/COLLSCAN', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db!;
      const legacySchema = new Schema({
        migrationId: { type: String, required: true },
        dataId: { type: String, required: true },
        error: { type: String },
        createdAt: { type: Date, default: () => new Date() }
      });
      legacySchema.index(
        { migrationId: 1, dataId: 1 },
        { name: 'migrationId_1_dataId_1', unique: true }
      );
      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('full_text_migration_failed', legacySchema);
      // 模拟旧 getMongoModel('full_text_migration_failed', schema) 无第 3 参数时的 Mongoose 自动复数化集合名。
      expect(legacyModel.collection.name).toBe('full_text_migration_faileds');
      expect(legacyModel.collection.name).toBe(FullTextMigrationFailedCollectionName);

      // 1. 通过旧 Mongoose 模型创建存量唯一索引并写入待重试行（含 __v: 0）
      await legacyModel.createIndexes();
      await legacyModel.create({
        migrationId: 'legacy-mig',
        dataId: '1',
        error: 'legacy error',
        createdAt: new Date('2026-11-30T10:00:00.000Z')
      });

      const collection = db.collection(FullTextMigrationFailedCollectionName);
      const beforeIndexes = await collection.indexes();

      // 2. 只增同步与巡检：零错误、零 optionDriftWarnings、零 missingIndexes，且不会新建单数集合
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [fullTextMigrationFailedMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'migrationId_1_dataId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [fullTextMigrationFailedMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(await collection.indexes()).toEqual(beforeIndexes);

      const collectionsAfterSync = (await db.listCollections().toArray()).map((item) => item.name);
      expect(collectionsAfterSync).toContain('full_text_migration_faileds');
      expect(collectionsAfterSync).not.toContain('full_text_migration_failed');

      // 3. 新旧双向读写互操作：新版读取旧模型写入的待重试行、新增行可被旧模型回读、新版清理后旧模型确认移除
      const repo = injectRepo(FullTextMigrationFailedRepoToken);
      const legacyRowsReadByNewRepo = await repo.listByMigrationId({ migrationId: 'legacy-mig' });
      expect(legacyRowsReadByNewRepo).toHaveLength(1);
      expect(legacyRowsReadByNewRepo[0]).toMatchObject({
        migrationId: 'legacy-mig',
        dataId: '1',
        error: 'legacy error',
        createdAt: new Date('2026-11-30T10:00:00.000Z')
      });

      await repo.upsertMany({
        items: [{ migrationId: 'legacy-mig', dataId: '2', error: 'new repo row' }]
      });
      const rowsReadByLegacyModel = await legacyModel
        .find({ migrationId: 'legacy-mig' })
        .sort({ dataId: 1 })
        .lean();
      expect(rowsReadByLegacyModel.map((item) => item.dataId)).toEqual(['1', '2']);

      expect(await repo.deleteByDataIds({ migrationId: 'legacy-mig', dataIds: ['1'] })).toBe(1);
      const remainingLegacyRows = await legacyModel.find({ migrationId: 'legacy-mig' }).lean();
      expect(remainingLegacyRows.map((item) => item.dataId)).toEqual(['2']);

      // 4. 写入多迁移样本并捕获真实仓储 Query 验证 explain('executionStats')
      await collection.insertMany(
        Array.from({ length: 40 }, (_, idx) => ({
          _id: new Types.ObjectId(),
          migrationId: idx < 10 ? 'target-mig' : `other-mig-${idx}`,
          dataId: String(idx),
          error: 'err',
          createdAt: new Date()
        }))
      );

      const model = harness.getModel(fullTextMigrationFailedMongoCollection);

      const findSpy = vi.spyOn(model, 'find');
      let capturedQuery: ReturnType<typeof model.find> | undefined;
      try {
        await repo.listByMigrationId({ migrationId: 'target-mig' });
        const result = findSpy.mock.results[0];
        if (result?.type === 'return') {
          capturedQuery = result.value;
        }
      } finally {
        findSpy.mockRestore();
      }

      expect(capturedQuery?.projection()).toEqual({
        _id: 1,
        migrationId: 1,
        dataId: 1,
        error: 1,
        createdAt: 1
      });
      expect(capturedQuery?.getOptions().sort).toEqual({ dataId: 1 });

      const explain = inspectMongoExplainResult(
        await capturedQuery!.clone().explain('executionStats')
      );
      expect(explain.hasCollscan).toBe(false);
      expect(explain.hasSort).toBe(false);
      expect(explain.usesIndex('migrationId_1_dataId_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos option, and rejects OceanBase/log DbSession', async () => {
    await runPhase1AHybridVerification({
      collections: [fullTextMigrationFailedMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(FullTextMigrationFailedRepoToken);

        await runInTransaction(
          async (mongoTx) => {
            await repo.upsertMany({
              items: [{ migrationId: 'hybrid-mig', dataId: '1', error: 'err' }],
              tx: mongoTx
            });
          },
          { repos: [FullTextMigrationFailedRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(await repo.listByMigrationId({ migrationId: 'hybrid-mig' })).toHaveLength(1);

        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.deleteByDataIds({
                migrationId: 'hybrid-mig',
                dataIds: ['1'],
                tx: mongoTx
              });
              throw new Error('rollback hybrid failed tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('rollback hybrid failed tx');
        expect(await repo.listByMigrationId({ migrationId: 'hybrid-mig' })).toHaveLength(1);

        // 空输入短路边界同样必须严格校验 OceanBase / log DbSession
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listByMigrationId({ migrationId: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.upsertMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByDataIds({ migrationId: '', dataIds: [], tx: obTx })
        );

        await expect(
          runInTransaction(
            (logSession) => repo.listByMigrationId({ migrationId: '', tx: logSession }),
            {
              dialect: 'mongo',
              datasource: 'log'
            }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction((logSession) => repo.upsertMany({ items: [], tx: logSession }), {
            dialect: 'mongo',
            datasource: 'log'
          })
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.deleteByDataIds({ migrationId: '', dataIds: [], tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
      }
    });
  });
});
