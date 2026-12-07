import type { Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbRuntimeNotConfiguredError
} from '@fastgpt/dal/db/errors';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import {
  SystemMigrationFailedRecordCollectionName,
  systemMigrationFailedRecordMongoCollection,
  type SystemMigrationFailedRecordMongoDoc
} from '../../../../db/repos/systemMigrationFailedRecord/mongo/schema';
import { type SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';

describe('SystemMigrationFailedRecordRepository Phase 1A runtime boundaries', () => {
  it('fails closed on closed runtime even for empty-array inputs', async () => {
    await closeDbRuntime();
    const repo = injectRepo(SystemMigrationFailedRecordRepoToken);

    expect(() => repo.countByMigrationIdsAndStage({ migrationIds: [] })).toThrow(
      DbRuntimeNotConfiguredError
    );
    expect(() => repo.findByMigrationId({ migrationId: 'mig-1' })).toThrow(
      DbRuntimeNotConfiguredError
    );
  });

  it('upgrades legacy { migrationId: 1, stageKey: 1 } index cleanly in place without rename/rebuild', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemMigrationFailedRecordMongoCollection,
        legacyIndexes: [{ key: { migrationId: 1, stageKey: 1 } }],
        expectedCreatedIndexNames: []
      });
      expect(liveIndexes.some((idx) => idx.name === 'migrationId_1_stageKey_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(SystemMigrationFailedRecordRepoToken);
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await assertPhase1APureOceanBaseFailClosed({
        invocations: [
          () => repo.findByMigrationId({ migrationId: 'mig-1' }),
          () => repo.countByMigrationIdsAndStage({ migrationIds: [] }),
          () =>
            repo.replaceByMigrationId({
              migrationId: 'mig-1',
              runId: 'run-1',
              failedRecords: [],
              tx: managed.session
            }),
          () => repo.deleteByMigrationId({ migrationId: 'mig-1' })
        ],
        expectedMessagePattern: /SystemMigrationFailedRecordRepository/
      });
    } finally {
      managed.dispose();
    }
  });

  it('routes through fallbackMongo in Phase 1A hybrid oceanbase mode and rejects foreign OceanBase tx', async () => {
    await runPhase1AHybridVerification({
      collections: [systemMigrationFailedRecordMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(SystemMigrationFailedRecordRepoToken);
        await runInTransaction(
          (tx) =>
            repo.replaceByMigrationId({
              migrationId: 'hybrid_failed',
              runId: 'run-hybrid',
              failedRecords: [{ stageKey: 'scan', data: { id: '1' }, reason: { message: 'bad' } }],
              tx
            }),
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );
        expect(await repo.findByMigrationId({ migrationId: 'hybrid_failed' })).toHaveLength(1);
        expect(await repo.countByMigrationIdsAndStage({ migrationIds: ['hybrid_failed'] })).toEqual(
          [{ migrationId: 'hybrid_failed', stageKey: 'scan', count: 1 }]
        );
        expect(await repo.deleteByMigrationId({ migrationId: 'hybrid_failed' })).toBe(1);

        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByMigrationId({ migrationId: 'hybrid_failed', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.countByMigrationIdsAndStage({ migrationIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.replaceByMigrationId({
            migrationId: 'hybrid_failed',
            runId: 'r-ob',
            failedRecords: [],
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByMigrationId({ migrationId: 'hybrid_failed', tx: obTx })
        );
      }
    });
  });
});

describe('SystemMigrationFailedRecordRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [systemMigrationFailedRecordMongoCollection]
  });

  for (const backendEntry of backends) {
    describe(`[${backendEntry.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(SystemMigrationFailedRecordRepoToken);

      beforeAll(async () => {
        ctx = await backendEntry.setup();
      });

      afterAll(async () => {
        await backendEntry.teardown();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      it('hits IXSCAN on find & aggregate explain via migrationId_1_stageKey_1', async () => {
        await runInTransaction(
          async (tx) => {
            await repo.replaceByMigrationId({
              migrationId: 'noise_mig',
              runId: 'r0',
              failedRecords: Array.from({ length: 30 }, (_, idx) => ({
                stageKey: 'scan',
                data: { row: idx },
                reason: { message: 'noise' }
              })),
              tx
            });
            await repo.replaceByMigrationId({
              migrationId: 'explain_mig',
              runId: 'r1',
              failedRecords: [{ stageKey: 'scan', data: { row: 1 }, reason: { message: 'bad' } }],
              tx
            });
          },
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        const collection = getDbRuntime('mongo').bindMongoModel<
          SystemMigrationFailedRecordMongoDoc,
          Model<SystemMigrationFailedRecordMongoDoc>
        >(systemMigrationFailedRecordMongoCollection).collection;
        const findExplain = inspectMongoExplainResult(
          await collection
            .find({ migrationId: 'explain_mig', stageKey: 'scan' })
            .sort({ _id: 1 })
            .explain('executionStats')
        );
        expect(findExplain.hasCollscan).toBe(false);
        expect(findExplain.usesIndex('migrationId_1_stageKey_1')).toBe(true);

        const aggExplain = inspectMongoExplainResult(
          await collection
            .aggregate([
              { $match: { migrationId: { $in: ['explain_mig'] } } },
              {
                $group: {
                  _id: { migrationId: '$migrationId', stageKey: '$stageKey' },
                  count: { $sum: 1 }
                }
              }
            ])
            .explain('executionStats')
        );
        expect(aggExplain.hasCollscan).toBe(false);
        expect(aggExplain.usesIndex('migrationId_1_stageKey_1')).toBe(true);
      });

      it('handles >500 (500 + 1) chunked replace, preserves insertion order on unbounded find, aggregates counts, and honors tx rollback', async () => {
        const records = Array.from({ length: 501 }, (_, index) => ({
          stageKey: index % 2 === 0 ? 'stage_even' : 'stage_odd',
          data: { index, label: `row-${index}` },
          reason: { message: `error-${index}` }
        }));

        await runInTransaction(
          async (tx) => {
            await repo.replaceByMigrationId({
              migrationId: 'batch_mig',
              runId: 'run-1',
              failedRecords: records,
              tx
            });
            await repo.replaceByMigrationId({
              migrationId: 'other_mig',
              runId: 'run-2',
              failedRecords: [
                { stageKey: 'stage_even', data: { index: 0 }, reason: { message: 'e' } }
              ],
              tx
            });
          },
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        const all = await repo.findByMigrationId({ migrationId: 'batch_mig' });
        expect(all).toHaveLength(501);
        expect(all.map((r) => r.data.index)).toEqual(records.map((_, i) => i));

        const evenOnly = await repo.findByMigrationId({
          migrationId: 'batch_mig',
          stageKey: 'stage_even'
        });
        expect(evenOnly).toHaveLength(251);
        expect(evenOnly.every((r) => r.stageKey === 'stage_even')).toBe(true);

        const counts = await repo.countByMigrationIdsAndStage({
          migrationIds: ['batch_mig', '', 'batch_mig', 'other_mig']
        });
        expect(counts).toEqual(
          expect.arrayContaining([
            { migrationId: 'batch_mig', stageKey: 'stage_even', count: 251 },
            { migrationId: 'batch_mig', stageKey: 'stage_odd', count: 250 },
            { migrationId: 'other_mig', stageKey: 'stage_even', count: 1 }
          ])
        );
        expect(await repo.countByMigrationIdsAndStage({ migrationIds: [] })).toEqual([]);
        expect(await repo.countByMigrationIdsAndStage({ migrationIds: [''] })).toEqual([]);

        // 权威失败记录读取遇损坏文档必须 Fail-Fast 暴露而非静默跳过
        const rawCollection = getDbRuntime('mongo')
          .bindMongoModel<
            SystemMigrationFailedRecordMongoDoc,
            Model<SystemMigrationFailedRecordMongoDoc>
          >(systemMigrationFailedRecordMongoCollection)
          .db.collection<Record<string, unknown>>(SystemMigrationFailedRecordCollectionName);
        await rawCollection.insertOne({
          migrationId: 'corrupt_failed_mig',
          runId: 'run-corrupt',
          stageKey: 123,
          data: { bad: true },
          reason: { message: 'missing-created-at-or-invalid-stage' }
        });
        await expect(repo.findByMigrationId({ migrationId: 'corrupt_failed_mig' })).rejects.toThrow(
          DbRecordCorruptedError
        );

        // 替换空数组清理原纪录，且事务失败完整回滚
        await expect(
          runInTransaction(
            async (tx) => {
              expect(await repo.deleteByMigrationId({ migrationId: 'batch_mig', tx })).toBe(501);
              throw new Error('abort delete');
            },
            { repos: [SystemMigrationFailedRecordRepoToken] }
          )
        ).rejects.toThrow('abort delete');
        expect(await repo.findByMigrationId({ migrationId: 'batch_mig' })).toHaveLength(501);

        expect(await repo.deleteByMigrationId({ migrationId: 'batch_mig' })).toBe(501);
        expect(await repo.findByMigrationId({ migrationId: 'batch_mig' })).toEqual([]);
      });

      it('requires an active transaction before deleting and rolls back entire snapshot when second insert batch fails', async () => {
        await runInTransaction(
          (tx) =>
            repo.replaceByMigrationId({
              migrationId: 'atomic_replace_mig',
              runId: 'run-old',
              failedRecords: [
                {
                  stageKey: 'old_stage',
                  data: { label: 'keep-me' },
                  reason: { message: 'legacy snapshot' }
                }
              ],
              tx
            }),
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        const model = getDbRuntime('mongo').bindMongoModel<
          SystemMigrationFailedRecordMongoDoc,
          Model<SystemMigrationFailedRecordMongoDoc>
        >(systemMigrationFailedRecordMongoCollection);
        const clientSession = await model.db.startSession();
        const inactiveTx = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: clientSession
        });
        try {
          await expect(
            repo.replaceByMigrationId({
              migrationId: 'atomic_replace_mig',
              runId: 'run-inactive',
              failedRecords: [],
              tx: inactiveTx.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          inactiveTx.dispose();
          await clientSession.endSession();
        }
        expect(await repo.findByMigrationId({ migrationId: 'atomic_replace_mig' })).toEqual([
          expect.objectContaining({
            stageKey: 'old_stage',
            data: { label: 'keep-me' },
            reason: { message: 'legacy snapshot' }
          })
        ]);

        // 模拟第 501 条（第二批）插入被 MongoDB 集合校验器拒绝：整批替换必须回滚，旧快照完整保留
        const db = model.db.db;
        expect(db).toBeDefined();
        await db!.command({
          collMod: SystemMigrationFailedRecordCollectionName,
          validator: { $nor: [{ 'data.poison': true }] }
        });
        try {
          const replacement: SystemMigrationFailedRecord[] = Array.from(
            { length: 501 },
            (_, index): SystemMigrationFailedRecord => ({
              stageKey: 'new_stage',
              data: index === 500 ? { index, poison: true } : { index },
              reason: { message: `new-${index}` }
            })
          );
          await expect(
            runInTransaction(
              (tx) =>
                repo.replaceByMigrationId({
                  migrationId: 'atomic_replace_mig',
                  runId: 'run-new',
                  failedRecords: replacement,
                  tx
                }),
              { repos: [SystemMigrationFailedRecordRepoToken] }
            )
          ).rejects.toThrow();
        } finally {
          await db!.command({
            collMod: SystemMigrationFailedRecordCollectionName,
            validator: {}
          });
        }

        expect(await repo.findByMigrationId({ migrationId: 'atomic_replace_mig' })).toEqual([
          expect.objectContaining({
            migrationId: 'atomic_replace_mig',
            runId: 'run-old',
            stageKey: 'old_stage',
            data: { label: 'keep-me' },
            reason: { message: 'legacy snapshot' }
          })
        ]);
      });
    });
  }
});
