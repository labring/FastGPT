import type { Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbRuntimeNotConfiguredError } from '@fastgpt/dal/db/errors';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import {
  SystemMigrationFailedRecordCollectionName,
  systemMigrationFailedRecordMongoCollection,
  type SystemMigrationFailedRecordMongoDoc
} from '../../../../db/repos/systemMigrationFailedRecord/mongo/schema';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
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
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.findByMigrationId({ migrationId: 'mig-1' }),
        () => repo.countByMigrationIdsAndStage({ migrationIds: [] }),
        () =>
          repo.replaceByMigrationId({
            migrationId: 'mig-1',
            runId: 'run-1',
            failedRecords: []
          }),
        () => repo.deleteByMigrationId({ migrationId: 'mig-1' })
      ],
      expectedMessagePattern: /SystemMigrationFailedRecordRepository/
    });
  });

  it('routes through fallbackMongo in Phase 1A hybrid oceanbase mode and rejects foreign OceanBase tx', async () => {
    await runPhase1AHybridVerification({
      collections: [systemMigrationFailedRecordMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(SystemMigrationFailedRecordRepoToken);
        await repo.replaceByMigrationId({
          migrationId: 'hybrid_failed',
          runId: 'run-hybrid',
          failedRecords: [{ stageKey: 'scan', data: { id: '1' }, reason: { message: 'bad' } }]
        });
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
        await repo.replaceByMigrationId({
          migrationId: 'noise_mig',
          runId: 'r0',
          failedRecords: Array.from({ length: 30 }, (_, idx) => ({
            stageKey: 'scan',
            data: { row: idx },
            reason: { message: 'noise' }
          }))
        });
        await repo.replaceByMigrationId({
          migrationId: 'explain_mig',
          runId: 'r1',
          failedRecords: [{ stageKey: 'scan', data: { row: 1 }, reason: { message: 'bad' } }]
        });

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

        await repo.replaceByMigrationId({
          migrationId: 'batch_mig',
          runId: 'run-1',
          failedRecords: records
        });
        await repo.replaceByMigrationId({
          migrationId: 'other_mig',
          runId: 'run-2',
          failedRecords: [{ stageKey: 'stage_even', data: { index: 0 }, reason: { message: 'e' } }]
        });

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
    });
  }
});
