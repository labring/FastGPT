import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbRecordCorruptedError,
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
import { FullTextMigrationLogRepoToken } from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo';
import { FullTextMigrationLogDomainReadSchema } from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo.type';
import {
  FullTextMigrationLogCollectionName,
  fullTextMigrationLogMongoCollection,
  type FullTextMigrationLogMongoDoc
} from '../../../../db/repos/fullTextMigrationLog/mongo/schema';

describe('FullTextMigrationLogRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection/indexes without OceanBase sentinel fields', () => {
    expect(Object.hasOwn(FullTextMigrationLogDomainReadSchema.shape, 'running_engine')).toBe(false);
    expect(Object.hasOwn(fullTextMigrationLogMongoCollection.schema.paths, 'running_engine')).toBe(
      false
    );

    expect(FullTextMigrationLogCollectionName).toBe('full_text_migration_logs');
    expect(fullTextMigrationLogMongoCollection.datasource).toBe('main');
    expect(
      fullTextMigrationLogMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        unique: options?.unique,
        partialFilterExpression: options?.partialFilterExpression
      }))
    ).toEqual([
      {
        key: { migrationId: 1 },
        name: 'migrationId_1',
        unique: true,
        partialFilterExpression: undefined
      },
      {
        key: { newEngine: 1 },
        name: 'newEngine_1_status_running',
        unique: true,
        partialFilterExpression: { status: 'running' }
      },
      {
        key: { status: 1, updatedAt: 1 },
        name: 'status_1_updatedAt_1',
        unique: undefined,
        partialFilterExpression: undefined
      }
    ]);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(FullTextMigrationLogRepoToken);
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByMigrationId({ migrationId: 'mig-1' }),
        () => repo.findRunningByEngine({ newEngine: 'milvus' }),
        () => repo.create({ data: { migrationId: 'mig-1', newEngine: 'milvus' } }),
        () => repo.updateByMigrationId({ migrationId: 'mig-1', data: { status: 'done' } })
      ],
      expectedMessagePattern: /FullTextMigrationLogRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [fullTextMigrationLogMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('rejects non-Date persisted timestamps in read schema while normalizing legacy nullish fields', () => {
    const id = createEntityId();
    const parsed = FullTextMigrationLogDomainReadSchema.parse({
      _id: id,
      migrationId: 'mig-legacy',
      newEngine: 'milvus',
      status: null,
      cursor: null,
      totalCount: null,
      processedCount: null,
      skippedCount: null,
      failedCount: null,
      error: null,
      updatedAt: null,
      createdAt: null
    });

    expect(parsed).toEqual({
      _id: id,
      migrationId: 'mig-legacy',
      newEngine: 'milvus',
      status: 'running',
      cursor: '',
      totalCount: 0,
      processedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: undefined,
      updatedAt: undefined,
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
        FullTextMigrationLogDomainReadSchema.safeParse({
          _id: id,
          migrationId: 'mig-bad-date',
          newEngine: 'milvus',
          updatedAt: invalidDate
        }).success
      ).toBe(false);
      expect(
        FullTextMigrationLogDomainReadSchema.safeParse({
          _id: id,
          migrationId: 'mig-bad-date',
          newEngine: 'milvus',
          createdAt: invalidDate
        }).success
      ).toBe(false);
    }
  });
});

describe('FullTextMigrationLogRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [fullTextMigrationLogMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(FullTextMigrationLogRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, empty/missing guards, strict write validation, and read fail-fast on corrupted rows', async () => {
        const t1 = new Date('2026-12-01T09:00:00.000Z');
        const t2 = new Date('2026-12-01T09:05:00.000Z');

        expect(await repo.findByMigrationId({ migrationId: '' })).toBeNull();
        expect(await repo.findByMigrationId({ migrationId: 'missing' })).toBeNull();
        expect(await repo.findRunningByEngine({ newEngine: 'milvus' })).toBeNull();
        expect(await repo.updateByMigrationId({ migrationId: '', data: { status: 'done' } })).toBe(
          false
        );
        expect(
          await repo.updateByMigrationId({ migrationId: 'missing', data: { status: 'done' } })
        ).toBe(false);

        const created = await repo.create({
          data: {
            migrationId: 'mig-crud-1',
            newEngine: 'milvus',
            status: 'running',
            cursor: '',
            totalCount: 100,
            processedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            updatedAt: t1,
            createdAt: t1
          }
        });

        expect(created).toMatchObject({
          migrationId: 'mig-crud-1',
          newEngine: 'milvus',
          status: 'running',
          cursor: '',
          totalCount: 100,
          processedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          updatedAt: t1,
          createdAt: t1
        });
        expect(created.error).toBeUndefined();

        expect(
          await repo.findByMigrationId({ migrationId: 'mig-crud-1', useReadReplica: true })
        ).toEqual(created);
        expect(
          await repo.findRunningByEngine({ newEngine: 'milvus', useReadReplica: true })
        ).toEqual(created);

        // 进度与错误更新、以及 error: null 清空字段
        expect(
          await repo.updateByMigrationId({
            migrationId: 'mig-crud-1',
            data: {
              status: 'failed',
              cursor: '42',
              processedCount: 40,
              skippedCount: 2,
              failedCount: 3,
              error: 'transient milvus error',
              updatedAt: t2
            }
          })
        ).toBe(true);

        const afterFail = await repo.findByMigrationId({ migrationId: 'mig-crud-1' });
        expect(afterFail).toMatchObject({
          status: 'failed',
          cursor: '42',
          processedCount: 40,
          skippedCount: 2,
          failedCount: 3,
          error: 'transient milvus error',
          updatedAt: t2
        });
        expect(await repo.findRunningByEngine({ newEngine: 'milvus' })).toBeNull();

        expect(
          await repo.updateByMigrationId({
            migrationId: 'mig-crud-1',
            data: { status: 'done', error: null }
          })
        ).toBe(true);
        const afterClear = await repo.findByMigrationId({ migrationId: 'mig-crud-1' });
        expect(afterClear?.status).toBe('done');
        expect(afterClear?.error).toBeUndefined();

        // CAS expected 条件：历史缺失 updatedAt 的 running 日志仅允许首个接管者命中，第二次立即返回 false
        await ctx.insertRawRow({
          table: FullTextMigrationLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            migrationId: 'mig-legacy-cas',
            newEngine: 'milvus',
            status: 'running',
            cursor: '7'
          }
        });
        const claimTime = new Date('2026-12-02T10:00:00.000Z');
        const [claimA, claimB] = await Promise.all([
          repo.updateByMigrationId({
            migrationId: 'mig-legacy-cas',
            data: { status: 'running', error: null, updatedAt: claimTime },
            expected: { status: 'running', updatedAt: null }
          }),
          repo.updateByMigrationId({
            migrationId: 'mig-legacy-cas',
            data: { status: 'running', error: null, updatedAt: claimTime },
            expected: { status: 'running', updatedAt: null }
          })
        ]);
        expect([claimA, claimB].filter(Boolean)).toHaveLength(1);
        expect(
          await repo.updateByMigrationId({
            migrationId: 'mig-legacy-cas',
            data: { status: 'running', updatedAt: new Date(claimTime.getTime() + 1000) },
            expected: { status: 'cancelled', updatedAt: claimTime }
          })
        ).toBe(false);
        expect(
          await repo.updateByMigrationId({
            migrationId: 'mig-legacy-cas',
            data: { status: 'done', updatedAt: new Date(claimTime.getTime() + 1000) },
            expected: { status: 'running', updatedAt: claimTime }
          })
        ).toBe(true);

        // 写契约拒绝非法入参
        await expect(
          repo.create({ data: { migrationId: '', newEngine: 'milvus' } })
        ).rejects.toThrow();
        await expect(
          repo.create({ data: { migrationId: 'mig-neg', newEngine: 'milvus', totalCount: -1 } })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              migrationId: 'mig-nan-date',
              newEngine: 'milvus',
              updatedAt: new Date(Number.NaN)
            }
          })
        ).rejects.toThrow();

        // 损坏记录：单查 Fail-Fast 抛 DbRecordCorruptedError
        await ctx.insertRawRow({
          table: FullTextMigrationLogCollectionName,
          row: {
            _id: new Types.ObjectId(),
            migrationId: 'mig-corrupted-date',
            newEngine: 'milvus',
            status: 'done',
            updatedAt: '2026-12-01T00:00:00.000Z'
          }
        });
        await expect(
          repo.findByMigrationId({ migrationId: 'mig-corrupted-date' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });

      it('enforces migrationId_1 and partial unique index newEngine_1_status_running (maps conflicts to DbUniqueConflictError while allowing non-running logs)', async () => {
        const running = await repo.create({
          data: { migrationId: 'mig-run-1', newEngine: 'milvus', status: 'running' }
        });
        expect(running.status).toBe('running');

        // 1. 同 engine 第二个 running 日志命中部分唯一索引 newEngine_1_status_running -> DbUniqueConflictError
        let partialCreateErr: unknown;
        try {
          await repo.create({
            data: { migrationId: 'mig-run-2', newEngine: 'milvus', status: 'running' }
          });
        } catch (err) {
          partialCreateErr = err;
        }
        expect(partialCreateErr).toBeInstanceOf(DbUniqueConflictError);
        expect(isDbUniqueConflictError(partialCreateErr)).toBe(true);

        // 2. 非 running 终态/取消态（done / failed / cancelled）不受部分唯一索引阻塞
        await repo.create({
          data: { migrationId: 'mig-done-1', newEngine: 'milvus', status: 'done' }
        });
        await repo.create({
          data: { migrationId: 'mig-failed-1', newEngine: 'milvus', status: 'failed' }
        });
        await repo.create({
          data: { migrationId: 'mig-cancelled-1', newEngine: 'milvus', status: 'cancelled' }
        });

        // 3. 重复 migrationId 命中 migrationId_1 -> DbUniqueConflictError
        await expect(
          repo.create({
            data: { migrationId: 'mig-done-1', newEngine: 'milvus', status: 'done' }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 4. 已有 running 时，将 cancelled/failed 日志 update 回 running 同样命中部分唯一索引 -> DbUniqueConflictError
        await expect(
          repo.updateByMigrationId({
            migrationId: 'mig-cancelled-1',
            data: { status: 'running' }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect((await repo.findByMigrationId({ migrationId: 'mig-cancelled-1' }))?.status).toBe(
          'cancelled'
        );

        // 5. 原 running 日志落终态后自动放行新 running 或续跑切回 running
        await repo.updateByMigrationId({
          migrationId: 'mig-run-1',
          data: { status: 'done' }
        });
        expect(
          await repo.updateByMigrationId({
            migrationId: 'mig-cancelled-1',
            data: { status: 'running' }
          })
        ).toBe(true);
        expect((await repo.findRunningByEngine({ newEngine: 'milvus' }))?.migrationId).toBe(
          'mig-cancelled-1'
        );
      });

      it('commits with afterCommit, reads uncommitted inside tx, serializes runTransactionalReadPair, supports ordinary ClientSession, and rolls back without reusing aborted tx', async () => {
        const model = getDbRuntime().bindMongoModel<
          FullTextMigrationLogMongoDoc,
          Model<FullTextMigrationLogMongoDoc>
        >(fullTextMigrationLogMongoCollection);
        const events: string[] = [];

        // 1. 普通非事务 ClientSession（inTransaction === false）透传
        const plainSession = await model.db.startSession();
        try {
          const { session: managedPlain } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: plainSession
          });
          await repo.create({
            data: { migrationId: 'mig-plain-session', newEngine: 'milvus', status: 'done' },
            tx: managedPlain
          });
          expect(
            (await repo.findByMigrationId({ migrationId: 'mig-plain-session', tx: managedPlain }))
              ?.status
          ).toBe('done');
        } finally {
          await plainSession.endSession();
        }

        // 2. 活跃事务提交 + 事务内读己之写 + afterCommit
        await runInTransaction(async (tx) => {
          const created = await repo.create({
            data: { migrationId: 'mig-tx-commit', newEngine: 'milvus', status: 'running' },
            tx
          });
          expect(
            await repo.findRunningByEngine({ newEngine: 'milvus', tx, useReadReplica: true })
          ).toEqual(created);
          expect(
            await repo.findByMigrationId({
              migrationId: 'mig-tx-commit',
              tx,
              useReadReplica: true
            })
          ).toEqual(created);

          tx.afterCommit(() => {
            events.push(`committed:${created.migrationId}`);
          });
        });
        expect(events).toEqual(['committed:mig-tx-commit']);

        // 3. 活跃事务内触发部分唯一索引 E11000（直接映射 DbUniqueConflictError，不复用已中止事务，不产生 251）
        let txConflict: unknown;
        try {
          await runInTransaction(async (tx) => {
            await repo.create({
              data: { migrationId: 'mig-tx-conflict', newEngine: 'milvus', status: 'running' },
              tx
            });
          });
        } catch (err) {
          txConflict = err;
        }
        expect(txConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(await repo.findByMigrationId({ migrationId: 'mig-tx-conflict' })).toBeNull();

        // 4. 活跃事务回滚
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.updateByMigrationId({
              migrationId: 'mig-tx-commit',
              data: { status: 'done' },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated log tx rollback');
          })
        ).rejects.toThrow('simulated log tx rollback');
        expect(abortedHook).not.toHaveBeenCalled();
        expect((await repo.findByMigrationId({ migrationId: 'mig-tx-commit' }))?.status).toBe(
          'running'
        );
      });
    });
  }
});

describe('FullTextMigrationLogRepository legacy upgrade indexes, explain plans & OceanBase hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy full_text_migration_logs indexes in place without drift and hits IXSCAN/EXPRESS_IXSCAN without SORT', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db!;
      const collection = db.collection(FullTextMigrationLogCollectionName);

      // 1. 预置与旧 schema.ts 完全一致的 3 条存量索引与存量文档（含 __v: 0）
      await collection.createIndex({ migrationId: 1 }, { name: 'migrationId_1', unique: true });
      await collection.createIndex(
        { newEngine: 1 },
        {
          name: 'newEngine_1_status_running',
          unique: true,
          partialFilterExpression: { status: 'running' }
        }
      );
      await collection.createIndex({ status: 1, updatedAt: 1 }, { name: 'status_1_updatedAt_1' });

      const legacyUpdatedAt = new Date('2026-11-30T10:00:00.000Z');
      await collection.insertOne({
        _id: new Types.ObjectId(),
        migrationId: 'legacy-mig-1',
        newEngine: 'milvus',
        status: 'done',
        cursor: '999',
        totalCount: 1000,
        processedCount: 990,
        skippedCount: 10,
        failedCount: 0,
        updatedAt: legacyUpdatedAt,
        createdAt: legacyUpdatedAt,
        __v: 0
      });

      const beforeIndexes = await collection.indexes();

      // 2. 只增同步与巡检：零错误、零 optionDriftWarnings、零 missingIndexes、零重建
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [fullTextMigrationLogMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'migrationId_1',
        'newEngine_1_status_running',
        'status_1_updatedAt_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [fullTextMigrationLogMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(await collection.indexes()).toEqual(beforeIndexes);

      // 3. 写入多条文档，捕获真实仓储 Query 验证 explain('executionStats') 命中对应索引且无 COLLSCAN/SORT
      const now = new Date();
      await collection.insertMany([
        ...Array.from({ length: 30 }, (_, idx) => ({
          _id: new Types.ObjectId(),
          migrationId: `hist-mig-${idx}`,
          newEngine: 'milvus',
          status: idx % 2 === 0 ? 'done' : 'failed',
          cursor: String(idx),
          totalCount: 10,
          processedCount: 10,
          skippedCount: 0,
          failedCount: 0,
          updatedAt: now,
          createdAt: now
        })),
        {
          _id: new Types.ObjectId(),
          migrationId: 'active-mig',
          newEngine: 'milvus',
          status: 'running',
          cursor: '10',
          totalCount: 50,
          processedCount: 10,
          skippedCount: 0,
          failedCount: 0,
          updatedAt: now,
          createdAt: now
        }
      ]);

      const repo = injectRepo(FullTextMigrationLogRepoToken);
      const model = harness.getModel(fullTextMigrationLogMongoCollection);

      const expectedProjection = {
        _id: 1,
        migrationId: 1,
        newEngine: 1,
        status: 1,
        cursor: 1,
        totalCount: 1,
        processedCount: 1,
        skippedCount: 1,
        failedCount: 1,
        error: 1,
        updatedAt: 1,
        createdAt: 1
      };

      // 3a. findByMigrationId -> 命中 migrationId_1
      const findByIdSpy = vi.spyOn(model, 'findOne');
      let capturedByIdQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByMigrationId({ migrationId: 'legacy-mig-1' });
        const result = findByIdSpy.mock.results[0];
        if (result?.type === 'return') {
          capturedByIdQuery = result.value;
        }
      } finally {
        findByIdSpy.mockRestore();
      }
      expect(capturedByIdQuery?.projection()).toEqual(expectedProjection);
      const byIdExplain = inspectMongoExplainResult(
        await capturedByIdQuery!.clone().explain('executionStats')
      );
      expect(byIdExplain.hasCollscan).toBe(false);
      expect(byIdExplain.hasSort).toBe(false);
      expect(byIdExplain.usesIndex('migrationId_1')).toBe(true);

      // 3b. findRunningByEngine -> 命中 partial unique index newEngine_1_status_running
      const findRunningSpy = vi.spyOn(model, 'findOne');
      let capturedRunningQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findRunningByEngine({ newEngine: 'milvus' });
        const result = findRunningSpy.mock.results[0];
        if (result?.type === 'return') {
          capturedRunningQuery = result.value;
        }
      } finally {
        findRunningSpy.mockRestore();
      }
      expect(capturedRunningQuery?.projection()).toEqual(expectedProjection);
      const runningExplain = inspectMongoExplainResult(
        await capturedRunningQuery!.clone().explain('executionStats')
      );
      expect(runningExplain.hasCollscan).toBe(false);
      expect(runningExplain.hasSort).toBe(false);
      expect(runningExplain.usesIndex('newEngine_1_status_running')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos option, and rejects OceanBase/log DbSession', async () => {
    await runPhase1AHybridVerification({
      collections: [fullTextMigrationLogMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(FullTextMigrationLogRepoToken);

        // 1. 通过 repos 自动推导 mongo 事务方言，不触发 OceanBase 执行器
        const created = await runInTransaction(
          async (mongoTx) =>
            repo.create({
              data: { migrationId: 'hybrid-mig-1', newEngine: 'milvus', status: 'running' },
              tx: mongoTx
            }),
          { repos: [FullTextMigrationLogRepoToken] }
        );
        expect(created.migrationId).toBe('hybrid-mig-1');
        expect(getOceanBaseTxCalls()).toBe(0);

        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.updateByMigrationId({
                migrationId: 'hybrid-mig-1',
                data: { status: 'done' },
                tx: mongoTx
              });
              throw new Error('rollback hybrid log tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('rollback hybrid log tx');
        expect((await repo.findByMigrationId({ migrationId: 'hybrid-mig-1' }))?.status).toBe(
          'running'
        );

        // 2. 传入 OceanBase DbSession 或 log 数据源 DbSession 必须 fail-closed 拒绝（含空 migrationId 短路路径）
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByMigrationId({ migrationId: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findRunningByEngine({ newEngine: 'milvus', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({
            data: { migrationId: 'hybrid-ob-fail', newEngine: 'milvus' },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateByMigrationId({ migrationId: '', data: { status: 'done' }, tx: obTx })
        );

        await expect(
          runInTransaction(
            (logSession) => repo.findByMigrationId({ migrationId: '', tx: logSession }),
            {
              dialect: 'mongo',
              datasource: 'log'
            }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.findRunningByEngine({ newEngine: 'milvus', tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) =>
              repo.create({
                data: { migrationId: 'hybrid-log-fail', newEngine: 'milvus' },
                tx: logSession
              }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) =>
              repo.updateByMigrationId({
                migrationId: '',
                data: { status: 'done' },
                tx: logSession
              }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
      }
    });
  });
});
