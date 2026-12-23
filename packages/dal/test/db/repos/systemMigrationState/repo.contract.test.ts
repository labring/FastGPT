import type { Model } from 'mongoose';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbRuntimeNotConfiguredError
} from '@fastgpt/dal/db/errors';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import { systemMigrationFailedRecordMongoCollection } from '../../../../db/repos/systemMigrationFailedRecord/mongo/schema';
import {
  SystemMigrationFailedRecordTableName,
  SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL
} from '../../../../db/repos/systemMigrationFailedRecord/oceanbase/table';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import type { SystemMigrationStateEnsureEntry } from '@fastgpt/dal/db/repos/systemMigrationState/repo.type';
import {
  SystemMigrationStateCollectionName,
  systemMigrationStateMongoCollection,
  type SystemMigrationStateMongoDoc
} from '../../../../db/repos/systemMigrationState/mongo/schema';
import {
  SystemMigrationStateTableName,
  SYSTEM_MIGRATION_STATE_OCEANBASE_DDL,
  type SystemMigrationStateDatabase
} from '../../../../db/repos/systemMigrationState/oceanbase/table';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  collectTestErrorCodes,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';

const EPOCH = new Date(0);

describe('SystemMigrationStateRepository runtime boundaries & OceanBase L0 contracts', () => {
  it('fails closed on closed runtime even for empty-array inputs', async () => {
    await closeDbRuntime();
    const repo = injectRepo(SystemMigrationStateRepoToken);

    expect(() => repo.ensureStates({ entries: [] })).toThrow(DbRuntimeNotConfiguredError);
    expect(() => repo.findByIds({ migrationIds: [] })).toThrow(DbRuntimeNotConfiguredError);
    expect(() => repo.getServerTime()).toThrow(DbRuntimeNotConfiguredError);
  });

  it('preserves zero-drift built-in _id index cleanly in place', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      await harness.client.connection.createCollection(SystemMigrationStateCollectionName);
      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemMigrationStateMongoCollection,
        legacyIndexes: [],
        expectedCreatedIndexNames: []
      });
      expect(liveIndexes.map((idx) => idx.name)).toEqual(['_id_']);
    } finally {
      await harness.close();
    }
  });

  it('declares binary exact-width primary key DDL for migration state IDs', () => {
    expect(SYSTEM_MIGRATION_STATE_OCEANBASE_DDL).toContain('`_id` VARBINARY(764) NOT NULL');
    expect(SYSTEM_MIGRATION_STATE_OCEANBASE_DDL).toContain('PRIMARY KEY (`_id`)');
  });

  it('compiles UTC_TIMESTAMP(3) queries, short-circuits empty IN arrays, and rejects foreign tx under oceanbase dialect', async () => {
    const executedSql: string[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      executedSql.push(compiled.sql);
      if (compiled.sql.includes('UTC_TIMESTAMP(3)')) {
        return { rows: [{ now_utc: new Date('2026-12-15T00:00:00.000Z') }] };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const foreignMongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      const repo = injectRepo(SystemMigrationStateRepoToken);

      await repo.ensureStates({ entries: [] });
      expect(await repo.findByIds({ migrationIds: [] })).toEqual([]);
      expect(executedSql).toHaveLength(0);

      const now = await repo.getServerTime();
      expect(now.toISOString()).toBe('2026-12-15T00:00:00.000Z');
      expect(executedSql.some((s) => s.includes('UTC_TIMESTAMP(3)'))).toBe(true);

      await expect(repo.ensureStates({ entries: [], tx: foreignMongoTx.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.markFailed({
          migrationId: 'mig-1',
          runId: 'r1',
          lastError: { message: 'boom', runId: 'r1', createdAt: new Date() },
          tx: foreignMongoTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose();
      await closeDbRuntime();
    }
  });
});

describe('SystemMigrationStateRepository live contract (dual-engine MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [
      systemMigrationStateMongoCollection,
      systemMigrationFailedRecordMongoCollection
    ],
    oceanBaseTables: [SystemMigrationStateTableName, SystemMigrationFailedRecordTableName],
    oceanBaseDdls: [
      SYSTEM_MIGRATION_STATE_OCEANBASE_DDL,
      SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL
    ]
  });

  for (const backendEntry of backends) {
    describe(`[${backendEntry.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(SystemMigrationStateRepoToken);
      const failedRecordRepo = injectRepo(SystemMigrationFailedRecordRepoToken);

      const getStateModel = () =>
        getDbRuntime('mongo').bindMongoModel<
          SystemMigrationStateMongoDoc,
          Model<SystemMigrationStateMongoDoc>
        >(systemMigrationStateMongoCollection);

      const getRawCollection = () =>
        getStateModel().db.collection<{ _id: string } & Record<string, unknown>>(
          SystemMigrationStateCollectionName
        );

      const getObDb = () => getOceanBaseExecutor<SystemMigrationStateDatabase>();

      beforeAll(async () => {
        ctx = await backendEntry.setup();
      }, 90_000);

      afterAll(async () => {
        await backendEntry.teardown();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      it('hits primary key / IDHACK index when looking up by _id and IN list', async () => {
        await repo.ensureStates({
          entries: [
            { id: 'explain_state_id' },
            { id: 'explain_state_id_2' },
            { id: 'explain_waiting', manual: true },
            ...Array.from({ length: 60 }, (_, i) => ({ id: `explain_noise_${i}` }))
          ]
        });
        if (ctx.dialect === 'mongo') {
          const rawExplain = await getRawCollection()
            .find({ _id: 'explain_state_id' }, { projection: { status: 1 } })
            .explain('executionStats');
          const inspected = inspectMongoExplainResult(rawExplain);
          expect(inspected.hasCollscan).toBe(false);
          expect(inspected.hasSort).toBe(false);
          expect(inspected.hasStage('IDHACK') || inspected.usesIndex('_id_')).toBe(true);

          const inExplain = inspectMongoExplainResult(
            await getRawCollection()
              .find({ _id: { $in: ['explain_state_id', 'explain_state_id_2'] } })
              .explain('executionStats')
          );
          expect(inExplain.hasCollscan).toBe(false);
          expect(inExplain.usesIndex('_id_')).toBe(true);
        } else {
          const obDb = getObDb();
          expect(
            await repo.claimLease({
              migrationId: 'explain_state_id',
              runId: 'run-explain',
              leaseDurationMs: 60_000
            })
          ).not.toBeNull();
          await sql`ANALYZE TABLE system_migration_states`.execute(obDb);
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: SystemMigrationStateRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(
              await repo.findByIds({
                migrationIds: ['explain_state_id', 'explain_state_id_2']
              })
            ).toHaveLength(2);
            expect(await repo.isSucceeded({ migrationId: 'explain_state_id' })).toBe(false);
            expect(
              await repo.isLeaseActive({ migrationId: 'explain_state_id', runId: 'run-explain' })
            ).toBe(true);
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(
              await repo.renewLease({
                migrationId: 'explain_state_id',
                runId: 'run-explain',
                leaseDurationMs: 90_000,
                tx
              })
            ).toBe(true);
            expect(
              await repo.saveCheckpoint({
                migrationId: 'explain_state_id',
                runId: 'run-explain',
                checkpoint: { cursor: 1 },
                tx
              })
            ).toBe(true);
            expect(
              await repo.touchActiveRun({
                migrationId: 'explain_state_id',
                runId: 'run-explain',
                now: new Date(),
                tx
              })
            ).toBe(true);
            expect(
              await repo.saveStageProgress({
                migrationId: 'explain_state_id',
                runId: 'run-explain',
                progress: { key: 's1', status: SystemMigrationStatusEnum.running },
                tx
              })
            ).toBe(true);
            expect(
              await repo.claimLease({
                migrationId: 'explain_state_id_2',
                runId: 'run-explain-2',
                leaseDurationMs: 60_000,
                tx
              })
            ).not.toBeNull();
            expect(
              await repo.markFailed({
                migrationId: 'explain_state_id_2',
                runId: 'run-explain-2',
                stageKey: 's1',
                lastError: {
                  message: 'explain-failed',
                  stageKey: 's1',
                  runId: 'run-explain-2',
                  createdAt: new Date()
                },
                failedStageKeys: ['s1'],
                tx
              })
            ).toBe(true);
            expect(await repo.resetFailed({ migrationId: 'explain_state_id_2', tx })).toBe(true);
            expect(await repo.enqueueManual({ migrationId: 'explain_waiting', tx })).toBe(true);
            expect(
              await repo.markSucceeded({
                migrationId: 'explain_state_id',
                runId: 'run-explain',
                tx
              })
            ).toBe(true);
          });
          const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
          expect(plans.length).toBeGreaterThanOrEqual(14);
          for (const { sql: querySql, plan } of plans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(
              /PRIMARY|range_key\(\[system_migration_states\._id\]\)/i
            );
          }
        }
      });

      it('idempotently ensures pending/waiting states across concurrent callers and >500 entries', async () => {
        const entries: SystemMigrationStateEnsureEntry[] = [
          { id: 'ensure_manual', manual: true },
          ...Array.from({ length: 505 }, (_, i) => ({ id: `ensure_auto_${i}` }))
        ];
        await Promise.all([repo.ensureStates({ entries }), repo.ensureStates({ entries })]);

        const [manual] = await repo.findByIds({ migrationIds: ['ensure_manual'] });
        expect(manual?.status).toBe(SystemMigrationStatusEnum.waiting);

        if (ctx.dialect === 'mongo') {
          await getRawCollection().updateOne(
            { _id: 'ensure_auto_0' },
            { $set: { status: SystemMigrationStatusEnum.succeeded } }
          );
        } else {
          await getObDb()
            .updateTable(SystemMigrationStateTableName)
            .set({ status: SystemMigrationStatusEnum.succeeded })
            .where('_id', '=', 'ensure_auto_0')
            .execute();
        }
        await repo.ensureStates({ entries: [{ id: 'ensure_auto_0' }] });
        const [preserved] = await repo.findByIds({ migrationIds: ['ensure_auto_0'] });
        expect(preserved?.status).toBe(SystemMigrationStatusEnum.succeeded);

        const batchIds = entries.filter((e) => !e.manual).map((e) => e.id);
        const allAuto = await repo.findByIds({ migrationIds: batchIds });
        expect(allAuto).toHaveLength(505);
        expect(await repo.findByIds({ migrationIds: [] })).toEqual([]);
      });

      it('keeps migration IDs differing only by trailing spaces distinct across ensure and read', async () => {
        const plainId = '20261220_trailing_identity';
        const spacedId = `${plainId} `;
        await repo.ensureStates({
          entries: [{ id: plainId, manual: true }, { id: spacedId }]
        });
        await repo.ensureStates({
          entries: [{ id: plainId, manual: true }, { id: spacedId }]
        });

        const states = await repo.findByIds({ migrationIds: [plainId, spacedId] });
        expect(states).toHaveLength(2);
        const stateById = new Map(states.map((state) => [state._id, state]));
        expect(stateById.get(plainId)?.status).toBe(SystemMigrationStatusEnum.waiting);
        expect(stateById.get(spacedId)?.status).toBe(SystemMigrationStatusEnum.pending);

        expect(
          await repo.claimLease({
            migrationId: plainId,
            runId: 'run-plain-id',
            leaseDurationMs: 60_000,
            allowWaiting: true
          })
        ).toMatchObject({ _id: plainId, status: SystemMigrationStatusEnum.running });
        expect(await repo.isLeaseActive({ migrationId: spacedId, runId: 'run-plain-id' })).toBe(
          false
        );
        expect(await repo.isLeaseActive({ migrationId: plainId, runId: 'run-plain-id' })).toBe(
          true
        );
        expect(
          await repo.saveCheckpoint({
            migrationId: plainId,
            runId: 'run-plain-id',
            checkpoint: { cursor: 1 }
          })
        ).toBe(true);

        const [plainAfter, spacedAfter] = await Promise.all([
          repo.findByIds({ migrationIds: [plainId] }),
          repo.findByIds({ migrationIds: [spacedId] })
        ]);
        expect(plainAfter[0]).toMatchObject({
          _id: plainId,
          status: SystemMigrationStatusEnum.running,
          checkpoint: { cursor: 1 }
        });
        expect(spacedAfter[0]).toMatchObject({
          _id: spacedId,
          status: SystemMigrationStatusEnum.pending
        });
        expect(spacedAfter[0]?.checkpoint).toBeUndefined();
      });

      it('reads authoritative server UTC time via getServerTime', async () => {
        const serverTime = await repo.getServerTime();
        expect(serverTime).toBeInstanceOf(Date);
        expect(Math.abs(Date.now() - serverTime.getTime())).toBeLessThan(60_000);
      });

      it('claims & renews leases using server time expressions and enforces runId fencing', async () => {
        await repo.ensureStates({ entries: [{ id: 'lease_task' }] });

        const claimSpy =
          ctx.dialect === 'mongo' ? vi.spyOn(getStateModel(), 'findOneAndUpdate') : undefined;
        const renewSpy =
          ctx.dialect === 'mongo' ? vi.spyOn(getStateModel(), 'updateOne') : undefined;
        try {
          const claims = await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
              repo.claimLease({
                migrationId: 'lease_task',
                runId: `run-${i}`,
                leaseDurationMs: 90_123
              })
            )
          );
          const winners = claims.filter((item) => item !== null);
          expect(winners).toHaveLength(1);
          const winner = winners[0]!;
          expect(winner.leaseExpireAt!.getTime() - winner.heartbeatAt!.getTime()).toBe(90_123);

          if (claimSpy !== undefined) {
            expect(claimSpy).toHaveBeenCalledWith(
              expect.any(Object),
              [
                {
                  $set: expect.objectContaining({
                    heartbeatAt: '$$NOW',
                    leaseExpireAt: { $add: ['$$NOW', 90_123] }
                  })
                }
              ],
              expect.objectContaining({
                projection: {
                  _id: 1,
                  status: 1,
                  runId: 1,
                  heartbeatAt: 1,
                  leaseExpireAt: 1,
                  lastStartedAt: 1,
                  checkpoint: 1,
                  'progress.key': 1,
                  'progress.status': 1
                },
                returnDocument: 'after'
              })
            );
          }

          expect(
            await repo.isLeaseActive({ migrationId: 'lease_task', runId: winner.runId! })
          ).toBe(true);
          expect(await repo.isLeaseActive({ migrationId: 'lease_task', runId: 'wrong-run' })).toBe(
            false
          );

          expect(
            await repo.renewLease({
              migrationId: 'lease_task',
              runId: winner.runId!,
              leaseDurationMs: 120_456
            })
          ).toBe(true);
          // 同一毫秒 / 字段值完全一致时重复 renewLease 与幂等 saveCheckpoint 仍应返回 true（matchedCount === 1）
          expect(
            await repo.renewLease({
              migrationId: 'lease_task',
              runId: winner.runId!,
              leaseDurationMs: 120_456
            })
          ).toBe(true);
          expect(
            await repo.saveCheckpoint({
              migrationId: 'lease_task',
              runId: winner.runId!,
              checkpoint: { cursor: 42 }
            })
          ).toBe(true);
          expect(
            await repo.saveCheckpoint({
              migrationId: 'lease_task',
              runId: winner.runId!,
              checkpoint: { cursor: 42 }
            })
          ).toBe(true);
          expect(
            await repo.renewLease({
              migrationId: 'lease_task',
              runId: 'wrong-run',
              leaseDurationMs: 120_456
            })
          ).toBe(false);

          if (renewSpy !== undefined) {
            expect(renewSpy).toHaveBeenCalledWith(
              expect.any(Object),
              [
                {
                  $set: expect.objectContaining({
                    heartbeatAt: '$$NOW',
                    leaseExpireAt: { $add: ['$$NOW', 120_456] }
                  })
                }
              ],
              expect.any(Object)
            );
          }
        } finally {
          claimSpy?.mockRestore();
          renewSpy?.mockRestore();
        }

        // allowFailed: 启动链失败仍持有未过期租约时 allowFailed 可续租，过期后 allowFailed 可接管
        await repo.ensureStates({ entries: [{ id: 'failed_startup_lease' }] });
        await repo.claimLease({
          migrationId: 'failed_startup_lease',
          runId: 'run-fail-1',
          leaseDurationMs: 30_000
        });
        await runInTransaction(
          (tx) =>
            repo.markFailed({
              migrationId: 'failed_startup_lease',
              runId: 'run-fail-1',
              lastError: { message: 'startup err', runId: 'run-fail-1', createdAt: new Date() },
              tx
            }),
          { repos: [SystemMigrationStateRepoToken] }
        );
        expect(
          await repo.renewLease({
            migrationId: 'failed_startup_lease',
            runId: 'run-fail-1',
            leaseDurationMs: 40_000,
            allowFailed: true
          })
        ).toBe(true);
        expect(
          await repo.claimLease({
            migrationId: 'failed_startup_lease',
            runId: 'run-fail-2',
            leaseDurationMs: 30_000,
            allowFailed: true
          })
        ).toBeNull();
        if (ctx.dialect === 'mongo') {
          await getRawCollection().updateOne(
            { _id: 'failed_startup_lease' },
            { $set: { leaseExpireAt: EPOCH } }
          );
        } else {
          await getObDb()
            .updateTable(SystemMigrationStateTableName)
            .set({ lease_expire_at: EPOCH })
            .where('_id', '=', 'failed_startup_lease')
            .execute();
        }
        expect(
          await repo.claimLease({
            migrationId: 'failed_startup_lease',
            runId: 'run-fail-2',
            leaseDurationMs: 30_000,
            allowFailed: true
          })
        ).toMatchObject({ status: SystemMigrationStatusEnum.running, runId: 'run-fail-2' });

        // 租约过期后允许接管，但旧 runId 写入均应被 fencing 拒绝
        if (ctx.dialect === 'mongo') {
          await getRawCollection().updateOne(
            { _id: 'lease_task' },
            { $set: { leaseExpireAt: EPOCH } }
          );
        } else {
          await getObDb()
            .updateTable(SystemMigrationStateTableName)
            .set({ lease_expire_at: EPOCH })
            .where('_id', '=', 'lease_task')
            .execute();
        }
        const [stale] = await repo.findByIds({ migrationIds: ['lease_task'] });
        const oldRunId = stale!.runId!;

        expect(await repo.isLeaseActive({ migrationId: 'lease_task', runId: oldRunId })).toBe(
          false
        );
        expect(
          await repo.saveCheckpoint({
            migrationId: 'lease_task',
            runId: oldRunId,
            checkpoint: { c: 1 }
          })
        ).toBe(false);
        expect(await repo.touchActiveRun({ migrationId: 'lease_task', runId: oldRunId })).toBe(
          false
        );
        expect(
          await repo.saveStageProgress({
            migrationId: 'lease_task',
            runId: oldRunId,
            progress: { key: 'scan', status: SystemMigrationStatusEnum.running }
          })
        ).toBe(false);
        expect(await repo.markSucceeded({ migrationId: 'lease_task', runId: oldRunId })).toBe(
          false
        );

        const takenOver = await repo.claimLease({
          migrationId: 'lease_task',
          runId: 'run-takeover',
          leaseDurationMs: 30_000
        });
        expect(takenOver?.runId).toBe('run-takeover');

        // runId 含 $ 前缀时通过 $literal 安全存储字面量，不触发聚合路径求值
        await repo.ensureStates({ entries: [{ id: 'literal_run_id_task' }] });
        const literalClaim = await repo.claimLease({
          migrationId: 'literal_run_id_task',
          runId: '$status',
          leaseDurationMs: 30_000
        });
        expect(literalClaim?.runId).toBe('$status');

        // allowWaiting & allowSucceeded & allowFailed 分支验证
        await repo.ensureStates({ entries: [{ id: 'waiting_skip', manual: true }] });
        expect(
          await repo.claimLease({
            migrationId: 'waiting_skip',
            runId: 'run-no-wait',
            leaseDurationMs: 10_000
          })
        ).toBeNull();
        const claimedWaiting = await repo.claimLease({
          migrationId: 'waiting_skip',
          runId: 'run-wait-ok',
          leaseDurationMs: 10_000,
          allowWaiting: true
        });
        expect(claimedWaiting?.status).toBe(SystemMigrationStatusEnum.running);
        await repo.markSucceeded({ migrationId: 'waiting_skip', runId: 'run-wait-ok' });
        expect(
          await repo.claimLease({
            migrationId: 'waiting_skip',
            runId: 'run-resumed',
            leaseDurationMs: 10_000,
            allowSucceeded: true
          })
        ).toMatchObject({ status: SystemMigrationStatusEnum.running, runId: 'run-resumed' });
      });

      it('projects narrow status in isSucceeded (tolerant of corrupt unrelated fields) and honors useReadReplica + majority readConcern', async () => {
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: SystemMigrationStateCollectionName,
                row: {
                  _id: 'corrupt_other_fields',
                  status: SystemMigrationStatusEnum.succeeded,
                  checkpoint: 'corrupt-non-object',
                  progress: 'corrupt-non-array',
                  result: { invalid: { nested: true } },
                  lastError: { invalid: true }
                }
              }
            : {
                table: SystemMigrationStateTableName,
                row: {
                  _id: 'corrupt_other_fields',
                  status: SystemMigrationStatusEnum.succeeded,
                  checkpoint: JSON.stringify('corrupt-non-object'),
                  progress: JSON.stringify('corrupt-non-array'),
                  result: JSON.stringify({ invalid: { nested: true } }),
                  last_error: JSON.stringify({ invalid: true })
                }
              }
        );

        const getReadPrefMode = (rp: unknown) =>
          typeof rp === 'object' && rp !== null && 'mode' in rp ? rp.mode : rp;

        const findOneSpy =
          ctx.dialect === 'mongo' ? vi.spyOn(getStateModel().collection, 'findOne') : undefined;
        try {
          expect(
            await repo.isSucceeded({
              migrationId: 'corrupt_other_fields',
              readConsistency: 'majority'
            })
          ).toBe(true);

          if (findOneSpy !== undefined) {
            const majorityOptions = findOneSpy.mock.lastCall?.[1];
            expect(majorityOptions?.projection).toEqual({ _id: 0, status: 1 });
            expect(getReadPrefMode(majorityOptions?.readPreference)).toBe('primary');
            expect(majorityOptions?.readConcern).toEqual({ level: 'majority' });
          }

          expect(
            await repo.isSucceeded({
              migrationId: 'corrupt_other_fields',
              useReadReplica: true
            })
          ).toBe(true);
          if (findOneSpy !== undefined) {
            const replicaOptions = findOneSpy.mock.lastCall?.[1];
            expect(getReadPrefMode(replicaOptions?.readPreference)).toBe('secondaryPreferred');
          }

          await runInTransaction(
            async (tx) => {
              expect(
                await repo.isSucceeded({
                  migrationId: 'corrupt_other_fields',
                  useReadReplica: true,
                  readConsistency: 'majority',
                  tx
                })
              ).toBe(true);
            },
            { repos: [SystemMigrationStateRepoToken] }
          );
          if (findOneSpy !== undefined) {
            const txnOptions = findOneSpy.mock.lastCall?.[1];
            expect(txnOptions?.readConcern).toBeUndefined();
            expect(txnOptions?.session).toBeDefined();
          }
        } finally {
          findOneSpy?.mockRestore();
        }

        expect(await repo.isSucceeded({ migrationId: 'non_existent' })).toBe(false);
        await expect(repo.findByIds({ migrationIds: ['corrupt_other_fields'] })).rejects.toThrow(
          DbRecordCorruptedError
        );
      });

      it('handles legacy progress: null and missing timestamps safely across findByIds, saveStageProgress, and markFailed', async () => {
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: SystemMigrationStateCollectionName,
                row: {
                  _id: 'legacy_null_progress',
                  status: SystemMigrationStatusEnum.pending,
                  progress: null,
                  runId: null,
                  lastError: null
                }
              }
            : {
                table: SystemMigrationStateTableName,
                row: {
                  _id: 'legacy_null_progress',
                  status: SystemMigrationStatusEnum.pending,
                  progress: null,
                  run_id: null,
                  last_error: null
                }
              }
        );

        const [loaded] = await repo.findByIds({ migrationIds: ['legacy_null_progress'] });
        expect(loaded).toMatchObject({
          _id: 'legacy_null_progress',
          status: SystemMigrationStatusEnum.pending
        });
        expect(loaded.progress).toBeUndefined();
        expect(loaded.runId).toBeUndefined();
        expect(loaded.lastError).toBeUndefined();

        await repo.claimLease({
          migrationId: 'legacy_null_progress',
          runId: 'run-null-progress',
          leaseDurationMs: 30_000
        });
        expect(
          await repo.saveStageProgress({
            migrationId: 'legacy_null_progress',
            runId: 'run-null-progress',
            progress: {
              key: 'stage_a',
              status: SystemMigrationStatusEnum.running,
              current: 1,
              total: 2
            }
          })
        ).toBe(true);
        expect(
          await repo.saveStageProgress({
            migrationId: 'legacy_null_progress',
            runId: 'run-null-progress',
            progress: {
              key: 'stage_a',
              status: SystemMigrationStatusEnum.succeeded,
              current: 2,
              total: 2
            }
          })
        ).toBe(true);

        // 重置 progress: null 后直接走 markFailed + failedStageKeys
        if (ctx.dialect === 'mongo') {
          await getRawCollection().updateOne(
            { _id: 'legacy_null_progress' },
            { $set: { progress: null } }
          );
        } else {
          await getObDb()
            .updateTable(SystemMigrationStateTableName)
            .set({ progress: null })
            .where('_id', '=', 'legacy_null_progress')
            .execute();
        }
        expect(
          await runInTransaction(
            (tx) =>
              repo.markFailed({
                migrationId: 'legacy_null_progress',
                runId: 'run-null-progress',
                stageKey: 'stage_a',
                lastError: {
                  message: 'failed on null progress',
                  stageKey: 'stage_a',
                  runId: 'run-null-progress',
                  createdAt: new Date()
                },
                failedStageKeys: ['stage_a', 'stage_b'],
                tx
              }),
            { repos: [SystemMigrationStateRepoToken] }
          )
        ).toBe(true);

        const [failedDoc] = await repo.findByIds({ migrationIds: ['legacy_null_progress'] });
        expect(failedDoc?.status).toBe(SystemMigrationStatusEnum.failed);
        expect(failedDoc?.progress).toHaveLength(2);
      });

      it('normalizes historical null progress fields via shared schema and rejects current > total in findByIds', async () => {
        const now = new Date();
        const okProgress = [
          {
            key: 'stage_ok',
            status: SystemMigrationStatusEnum.running,
            params: null,
            current: null,
            total: 2,
            error: null,
            updatedAt: now
          }
        ];
        const badProgress = [
          {
            key: 'stage_bad',
            status: SystemMigrationStatusEnum.running,
            current: 2,
            total: 1,
            updatedAt: now
          }
        ];
        if (ctx.dialect === 'mongo') {
          await getRawCollection().insertMany([
            {
              _id: 'legacy_null_stage_fields',
              status: SystemMigrationStatusEnum.running,
              progress: okProgress
            },
            {
              _id: 'corrupt_progress_range',
              status: SystemMigrationStatusEnum.succeeded,
              progress: badProgress
            }
          ]);
        } else {
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: 'legacy_null_stage_fields',
              status: SystemMigrationStatusEnum.running,
              progress: JSON.stringify(okProgress)
            }
          });
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: 'corrupt_progress_range',
              status: SystemMigrationStatusEnum.succeeded,
              progress: JSON.stringify(badProgress)
            }
          });
        }

        const [normalized] = await repo.findByIds({ migrationIds: ['legacy_null_stage_fields'] });
        expect(normalized?.progress).toEqual([
          {
            key: 'stage_ok',
            status: SystemMigrationStatusEnum.running,
            updatedAt: now,
            total: 2
          }
        ]);

        // 权威读取 findByIds 复用共享进度契约拒绝 current > total；窄终态门禁 isSucceeded 仍容忍次要字段损坏
        expect(await repo.isSucceeded({ migrationId: 'corrupt_progress_range' })).toBe(true);
        await expect(repo.findByIds({ migrationIds: ['corrupt_progress_range'] })).rejects.toThrow(
          DbRecordCorruptedError
        );
      });

      it('returns narrow claimed lease view in claimLease without dangling leases when unrelated legacy fields are corrupt', async () => {
        const now = new Date();
        if (ctx.dialect === 'mongo') {
          await getRawCollection().insertMany([
            {
              _id: 'claim_dirty_last_error',
              status: SystemMigrationStatusEnum.pending,
              checkpoint: { cursor: 'p1' },
              lastError: { message: '', runId: 'legacy-run', createdAt: now },
              result: { invalid: { nested: true } },
              createdAt: 'not-a-date'
            },
            {
              _id: 'claim_dirty_progress_range',
              status: SystemMigrationStatusEnum.running,
              runId: 'stale-run-1',
              leaseExpireAt: EPOCH,
              checkpoint: { cursor: 'r1' },
              progress: [
                {
                  key: 'stage_a',
                  status: SystemMigrationStatusEnum.running,
                  current: 2,
                  total: 1,
                  error: { message: '' },
                  updatedAt: now
                }
              ]
            },
            {
              _id: 'claim_dirty_progress_no_updated_at',
              status: SystemMigrationStatusEnum.failed,
              runId: 'stale-run-2',
              leaseExpireAt: EPOCH,
              lastError: { message: '' },
              progress: [
                {
                  key: 'stage_b',
                  status: SystemMigrationStatusEnum.succeeded
                }
              ]
            }
          ]);
        } else {
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: 'claim_dirty_last_error',
              status: SystemMigrationStatusEnum.pending,
              checkpoint: JSON.stringify({ cursor: 'p1' }),
              last_error: JSON.stringify({ message: '', runId: 'legacy-run', createdAt: now }),
              result: JSON.stringify({ invalid: { nested: true } })
            }
          });
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: 'claim_dirty_progress_range',
              status: SystemMigrationStatusEnum.running,
              run_id: 'stale-run-1',
              lease_expire_at: EPOCH,
              checkpoint: JSON.stringify({ cursor: 'r1' }),
              progress: JSON.stringify([
                {
                  key: 'stage_a',
                  status: SystemMigrationStatusEnum.running,
                  current: 2,
                  total: 1,
                  error: { message: '' },
                  updatedAt: now
                }
              ])
            }
          });
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: 'claim_dirty_progress_no_updated_at',
              status: SystemMigrationStatusEnum.failed,
              run_id: 'stale-run-2',
              lease_expire_at: EPOCH,
              last_error: JSON.stringify({ message: '' }),
              progress: JSON.stringify([
                {
                  key: 'stage_b',
                  status: SystemMigrationStatusEnum.succeeded
                }
              ])
            }
          });
        }

        const claimedPending = await repo.claimLease({
          migrationId: 'claim_dirty_last_error',
          runId: 'run-clean-1',
          leaseDurationMs: 30_000
        });
        expect(claimedPending).toMatchObject({
          _id: 'claim_dirty_last_error',
          status: SystemMigrationStatusEnum.running,
          runId: 'run-clean-1',
          checkpoint: { cursor: 'p1' }
        });
        expect(claimedPending?.heartbeatAt).toBeInstanceOf(Date);
        expect(claimedPending?.leaseExpireAt).toBeInstanceOf(Date);
        expect(claimedPending?.lastStartedAt).toBeInstanceOf(Date);
        expect(claimedPending).not.toHaveProperty('lastError');
        expect(claimedPending).not.toHaveProperty('result');
        expect(claimedPending).not.toHaveProperty('createdAt');
        expect(
          await repo.isLeaseActive({
            migrationId: 'claim_dirty_last_error',
            runId: 'run-clean-1'
          })
        ).toBe(true);
        expect(
          await repo.markSucceeded({
            migrationId: 'claim_dirty_last_error',
            runId: 'run-clean-1'
          })
        ).toBe(true);

        const claimedExpiredRunning = await repo.claimLease({
          migrationId: 'claim_dirty_progress_range',
          runId: 'run-clean-2',
          leaseDurationMs: 30_000
        });
        expect(claimedExpiredRunning).toMatchObject({
          _id: 'claim_dirty_progress_range',
          status: SystemMigrationStatusEnum.running,
          runId: 'run-clean-2',
          checkpoint: { cursor: 'r1' },
          progress: [{ key: 'stage_a', status: SystemMigrationStatusEnum.running }]
        });
        expect(claimedExpiredRunning?.progress?.[0]).toEqual({
          key: 'stage_a',
          status: SystemMigrationStatusEnum.running
        });
        // 全量权威读仍对损坏的 current > total 保持 Fail-Fast
        await expect(
          repo.findByIds({ migrationIds: ['claim_dirty_progress_range'] })
        ).rejects.toThrow(DbRecordCorruptedError);
        expect(
          await repo.renewLease({
            migrationId: 'claim_dirty_progress_range',
            runId: 'run-clean-2',
            leaseDurationMs: 45_000
          })
        ).toBe(true);

        const claimedExpiredFailed = await repo.claimLease({
          migrationId: 'claim_dirty_progress_no_updated_at',
          runId: 'run-clean-3',
          leaseDurationMs: 30_000,
          allowFailed: true
        });
        expect(claimedExpiredFailed).toMatchObject({
          _id: 'claim_dirty_progress_no_updated_at',
          status: SystemMigrationStatusEnum.running,
          runId: 'run-clean-3',
          progress: [{ key: 'stage_b', status: SystemMigrationStatusEnum.succeeded }]
        });
        expect(claimedExpiredFailed).not.toHaveProperty('lastError');
        expect(
          await repo.markSucceeded({
            migrationId: 'claim_dirty_progress_no_updated_at',
            runId: 'run-clean-3'
          })
        ).toBe(true);
      });

      it('requires an active transaction on markFailed before mutating state and rolls back partial stage failure', async () => {
        await repo.ensureStates({ entries: [{ id: 'mark_failed_tx_guard' }] });
        await repo.claimLease({
          migrationId: 'mark_failed_tx_guard',
          runId: 'run-guard',
          leaseDurationMs: 60_000
        });
        await repo.saveStageProgress({
          migrationId: 'mark_failed_tx_guard',
          runId: 'run-guard',
          progress: { key: 's1', status: SystemMigrationStatusEnum.running }
        });

        const clientSession =
          ctx.dialect === 'mongo' ? await getStateModel().db.startSession() : undefined;
        const inactiveTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'main',
          nativeTx: clientSession ?? {}
        });
        if (ctx.dialect === 'oceanbase') {
          inactiveTx.dispose('aborted');
        }
        try {
          await expect(
            repo.markFailed({
              migrationId: 'mark_failed_tx_guard',
              runId: 'run-guard',
              stageKey: 's1',
              lastError: {
                message: 'should fail guard',
                stageKey: 's1',
                runId: 'run-guard',
                createdAt: new Date()
              },
              tx: inactiveTx.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          inactiveTx.dispose();
          await clientSession?.endSession();
        }

        const [afterGuard] = await repo.findByIds({ migrationIds: ['mark_failed_tx_guard'] });
        expect(afterGuard?.status).toBe(SystemMigrationStatusEnum.running);
        expect(afterGuard?.lastError).toBeUndefined();

        if (ctx.dialect === 'mongo') {
          // 若第二阶段的 progress 更新被集合校验器拒绝，整个 markFailed 事务回滚，状态保持 running
          const db = getStateModel().db.db;
          expect(db).toBeDefined();
          await db!.command({
            collMod: SystemMigrationStateCollectionName,
            validator: { $nor: [{ 'progress.error.message': 'poison-stage-error' }] }
          });
          try {
            let thrown: unknown;
            try {
              await runInTransaction(
                (tx) =>
                  repo.markFailed({
                    migrationId: 'mark_failed_tx_guard',
                    runId: 'run-guard',
                    stageKey: 's1',
                    lastError: {
                      message: 'poison-stage-error',
                      stageKey: 's1',
                      runId: 'run-guard',
                      createdAt: new Date()
                    },
                    tx
                  }),
                { repos: [SystemMigrationStateRepoToken] }
              );
            } catch (error) {
              thrown = error;
            }
            expect(thrown).toBeInstanceOf(Error);
            expect(collectTestErrorCodes(thrown)).toEqual(expect.arrayContaining([121]));
          } finally {
            await db!.command({
              collMod: SystemMigrationStateCollectionName,
              validator: {}
            });
          }
        } else {
          // OceanBase 下在 markFailed 后写入重复主键使事务失败，验证 markFailed 与后续写同事务完整回滚
          const dupId = createEntityId();
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: { _id: dupId, status: SystemMigrationStatusEnum.pending }
          });
          let thrown: unknown;
          try {
            await runInTransaction(
              async (tx) => {
                expect(
                  await repo.markFailed({
                    migrationId: 'mark_failed_tx_guard',
                    runId: 'run-guard',
                    stageKey: 's1',
                    lastError: {
                      message: 'should rollback on dup',
                      stageKey: 's1',
                      runId: 'run-guard',
                      createdAt: new Date()
                    },
                    tx
                  })
                ).toBe(true);
                await getOceanBaseExecutor({ tx })
                  .insertInto(SystemMigrationStateTableName)
                  .values({ _id: dupId, status: SystemMigrationStatusEnum.pending })
                  .execute();
              },
              { repos: [SystemMigrationStateRepoToken] }
            );
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(Error);
          expect(collectTestErrorCodes(thrown)).toEqual(
            expect.arrayContaining(['ER_DUP_ENTRY', 1062])
          );
        }

        const [afterRollback] = await repo.findByIds({ migrationIds: ['mark_failed_tx_guard'] });
        expect(afterRollback?.status).toBe(SystemMigrationStatusEnum.running);
        expect(afterRollback?.lastError).toBeUndefined();
        expect(afterRollback?.progress?.[0]?.status).toBe(SystemMigrationStatusEnum.running);
      });

      it('preserves non-array corrupt progress on saveStageProgress and markFailed and exposes corruption on read', async () => {
        const migrationId = 'corrupt_object_progress';
        const runId = 'run-corrupt-object';
        const now = new Date();
        if (ctx.dialect === 'mongo') {
          await getRawCollection().insertOne({
            _id: migrationId,
            status: SystemMigrationStatusEnum.running,
            runId,
            heartbeatAt: now,
            leaseExpireAt: new Date(Date.now() + 60_000),
            progress: {
              key: 'stage_a',
              status: SystemMigrationStatusEnum.running,
              updatedAt: now
            }
          });
        } else {
          await ctx.insertRawRow({
            table: SystemMigrationStateTableName,
            row: {
              _id: migrationId,
              status: SystemMigrationStatusEnum.running,
              run_id: runId,
              heartbeat_at: now,
              lease_expire_at: new Date(Date.now() + 60_000),
              progress: JSON.stringify({
                key: 'stage_a',
                status: SystemMigrationStatusEnum.running,
                updatedAt: now
              })
            }
          });
        }

        const readRawProgress = async () => {
          if (ctx.dialect === 'mongo') {
            const raw = await getRawCollection().findOne({ _id: migrationId });
            return { status: raw?.status, progress: raw?.progress, lastError: raw?.lastError };
          }
          const raw = await getObDb()
            .selectFrom(SystemMigrationStateTableName)
            .select(['status', 'progress', 'last_error'])
            .where('_id', '=', migrationId)
            .executeTakeFirst();
          return {
            status: raw?.status,
            progress: typeof raw?.progress === 'string' ? JSON.parse(raw.progress) : raw?.progress,
            lastError: raw?.last_error
          };
        };

        expect(
          await repo.saveStageProgress({
            migrationId,
            runId,
            progress: { key: 'stage_b', status: SystemMigrationStatusEnum.running }
          })
        ).toBe(false);
        const afterSave = await readRawProgress();
        expect(Array.isArray(afterSave.progress)).toBe(false);
        expect(afterSave.progress).toMatchObject({
          key: 'stage_a',
          status: SystemMigrationStatusEnum.running
        });

        expect(
          await runInTransaction(
            (tx) =>
              repo.markFailed({
                migrationId,
                runId,
                stageKey: 'stage_b',
                lastError: {
                  message: 'boom',
                  stageKey: 'stage_b',
                  runId,
                  createdAt: new Date()
                },
                failedStageKeys: ['stage_b', 'stage_c'],
                tx
              }),
            { repos: [SystemMigrationStateRepoToken] }
          )
        ).toBe(true);
        const afterFailed = await readRawProgress();
        expect(afterFailed.status).toBe(SystemMigrationStatusEnum.failed);
        expect(Array.isArray(afterFailed.progress)).toBe(false);
        expect(afterFailed.progress).toMatchObject({
          key: 'stage_a',
          status: SystemMigrationStatusEnum.running
        });
        await expect(repo.findByIds({ migrationIds: [migrationId] })).rejects.toThrow(
          DbRecordCorruptedError
        );
      });

      it('supports long lease durations beyond INT32 microseconds on claim and renew', async () => {
        const migrationId = 'long_lease_task';
        await repo.ensureStates({ entries: [{ id: migrationId }] });
        const claimDuration = 2 * 60 * 60 * 1000;
        const claimed = await repo.claimLease({
          migrationId,
          runId: 'run-long-lease',
          leaseDurationMs: claimDuration
        });
        expect(claimed).not.toBeNull();
        expect(claimed!.leaseExpireAt!.getTime() - claimed!.heartbeatAt!.getTime()).toBe(
          claimDuration
        );

        const renewDuration = 24 * 60 * 60 * 1000;
        expect(
          await repo.renewLease({
            migrationId,
            runId: 'run-long-lease',
            leaseDurationMs: renewDuration
          })
        ).toBe(true);
        const [renewed] = await repo.findByIds({ migrationIds: [migrationId] });
        expect(renewed!.leaseExpireAt!.getTime() - renewed!.heartbeatAt!.getTime()).toBe(
          renewDuration
        );
      });

      it('preserves backslash and trailing-space identifiers and JSON under NO_BACKSLASH_ESCAPES', async () => {
        if (ctx.dialect !== 'oceanbase') return;
        const migrationId = 'ns_state\\a"b ';
        const runId = 'run\\a"b ';
        const checkpoint = { 'k\\"1': 'v\\1', nested: { q: 'x\\y"z' } };

        await runInTransaction(
          async (tx) => {
            const obDb = getOceanBaseExecutor<SystemMigrationStateDatabase>({ tx });
            const modeRow = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
              obDb
            );
            const originalMode = modeRow.rows[0]?.mode ?? '';
            const nextMode = originalMode
              ? `${originalMode},NO_BACKSLASH_ESCAPES`
              : 'NO_BACKSLASH_ESCAPES';
            await sql`SET SESSION sql_mode = ${nextMode}`.execute(obDb);
            try {
              await repo.ensureStates({ entries: [{ id: migrationId }], tx });
              const claimed = await repo.claimLease({
                migrationId,
                runId,
                leaseDurationMs: 60_000,
                tx
              });
              expect(claimed?._id).toBe(migrationId);
              expect(claimed?.runId).toBe(runId);
              expect(await repo.isLeaseActive({ migrationId, runId, tx })).toBe(true);
              expect(await repo.isLeaseActive({ migrationId, runId: runId.trimEnd(), tx })).toBe(
                false
              );
              expect(await repo.saveCheckpoint({ migrationId, runId, checkpoint, tx })).toBe(true);
              expect(
                await repo.saveStageProgress({
                  migrationId,
                  runId,
                  progress: {
                    key: 'stage\\a"b ',
                    status: SystemMigrationStatusEnum.running,
                    params: { 'p\\1': 'x\\1' }
                  },
                  tx
                })
              ).toBe(true);
              const [loaded] = await repo.findByIds({ migrationIds: [migrationId], tx });
              expect(loaded?._id).toBe(migrationId);
              expect(loaded?.checkpoint).toEqual(checkpoint);
              expect(loaded?.progress?.[0]).toMatchObject({
                key: 'stage\\a"b ',
                status: SystemMigrationStatusEnum.running,
                params: { 'p\\1': 'x\\1' }
              });
              expect(
                await repo.renewLease({
                  migrationId,
                  runId,
                  leaseDurationMs: 120_000,
                  tx
                })
              ).toBe(true);
              expect(
                await repo.markFailed({
                  migrationId,
                  runId,
                  stageKey: 'stage\\a"b ',
                  lastError: {
                    message: 'fail \\ "',
                    stageKey: 'stage\\a"b ',
                    runId,
                    createdAt: new Date()
                  },
                  failedStageKeys: ['stage\\a"b '],
                  tx
                })
              ).toBe(true);
            } finally {
              await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
            }
          },
          { repos: [SystemMigrationStateRepoToken] }
        );

        const [persisted] = await repo.findByIds({ migrationIds: [migrationId] });
        expect(persisted?._id).toBe(migrationId);
        expect(persisted?.status).toBe(SystemMigrationStatusEnum.failed);
        expect(persisted?.lastError?.message).toBe('fail \\ "');
      });

      it('commits/rolls back markFailed/markSucceeded atomically with failed records inside runInTransaction and supports resetFailed/enqueueManual', async () => {
        await repo.ensureStates({
          entries: [{ id: 'txn_task' }, { id: 'manual_task', manual: true }]
        });
        expect(await repo.enqueueManual({ migrationId: 'manual_task' })).toBe(true);
        expect(await repo.enqueueManual({ migrationId: 'manual_task' })).toBe(false);

        await repo.claimLease({
          migrationId: 'txn_task',
          runId: 'run-txn',
          leaseDurationMs: 60_000
        });

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.markSucceeded({ migrationId: 'txn_task', runId: 'run-txn', tx });
              await failedRecordRepo.replaceByMigrationId({
                migrationId: 'txn_task',
                runId: 'run-txn',
                failedRecords: [
                  { stageKey: 's1', data: { id: '1' }, reason: { message: 'rollback check' } }
                ],
                tx
              });
              throw new Error('force rollback');
            },
            { repos: [SystemMigrationStateRepoToken, SystemMigrationFailedRecordRepoToken] }
          )
        ).rejects.toThrow('force rollback');

        const [afterRollback] = await repo.findByIds({ migrationIds: ['txn_task'] });
        expect(afterRollback?.status).toBe(SystemMigrationStatusEnum.running);
        expect(await failedRecordRepo.findByMigrationId({ migrationId: 'txn_task' })).toEqual([]);

        await runInTransaction(
          async (tx) => {
            expect(
              await repo.markFailed({
                migrationId: 'txn_task',
                runId: 'run-txn',
                stageKey: 's1',
                lastError: {
                  message: 'err',
                  stageKey: 's1',
                  runId: 'run-txn',
                  createdAt: new Date()
                },
                failedStageKeys: ['s1'],
                tx
              })
            ).toBe(true);
            await failedRecordRepo.replaceByMigrationId({
              migrationId: 'txn_task',
              runId: 'run-txn',
              failedRecords: [{ stageKey: 's1', data: { id: '1' }, reason: { message: 'bad' } }],
              tx
            });
          },
          { repos: [SystemMigrationStateRepoToken, SystemMigrationFailedRecordRepoToken] }
        );
        expect(await repo.resetFailed({ migrationId: 'txn_task' })).toBe(true);
        expect(await repo.resetFailed({ migrationId: 'txn_task' })).toBe(false);
      });
    });
  }
});
