import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createOceanBaseTestHarness } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { selectCoreOceanBaseDdls } from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import {
  getSystemMigrationFailedRecordCollection,
  getSystemMigrationStateCollection
} from '@test/utils/systemMigrationFixture';
import type { SystemMigration, SystemMigrationLogger } from '@/migration/registry';
import { createSystemMigrationRunner } from '@/migration/runner';
import {
  getSystemMigrationFailedRecords,
  getSystemMigrationList,
  retrySystemMigration,
  startManualSystemMigration
} from '@/migration/service';

const BUSINESS_COLLECTION = 'migration_hybrid_legacy_business';
const MIGRATION_ID = '20261220_hybrid_legacy_migration_store';
const MIXED_LEGACY_ID = '20261220_hybrid_mixed_legacy';
const MIXED_PRIMARY_ID = '20261220_hybrid_mixed_primary';
const MIXED_DEPENDENT_ID = '20261220_hybrid_mixed_dependent';
const checkpointSchema = z.object({ completed: z.number().int().min(0) });

const createLogger = (): SystemMigrationLogger => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
});

const configureHybridRuntime = () => {
  let oceanBaseAccessCount = 0;
  const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
  configureDbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_migration',
    oceanBaseExecutorResolver: () => {
      oceanBaseAccessCount += 1;
      throw new Error('Legacy migration must not access the primary OceanBase executor');
    },
    transactionRunner: async () => {
      oceanBaseAccessCount += 1;
      throw new Error('Legacy migration must not open a primary OceanBase transaction');
    },
    fallbackMongo: {
      mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
      mongoModelBinder: mongoDeps.mongoModelBinder,
      transactionRunner: mongoDeps.transactionRunner
    }
  });
  return {
    getOceanBaseAccessCount: () => oceanBaseAccessCount
  };
};

describe('system migration hybrid store ownership', () => {
  afterEach(async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
    vi.restoreAllMocks();
  });

  it('commits legacy write batches with checkpoints, rolls back failures, and retries through companion Mongo', async () => {
    await closeDbRuntime();
    const runtimeProbe = configureHybridRuntime();
    const businessCollection = () =>
      connectionMongo.connection.collection<{ _id: string; runId: string }>(BUSINESS_COLLECTION);
    await getSystemMigrationStateCollection().deleteMany({ _id: MIGRATION_ID });
    await getSystemMigrationFailedRecordCollection().deleteMany({ migrationId: MIGRATION_ID });
    await businessCollection().deleteMany({});

    let batchTwoAttempts = 0;
    const migration: SystemMigration = {
      id: MIGRATION_ID,
      version: '4.19.0',
      requiresLegacyMongo: true,
      manual: true,
      nameKey: 'system_migration:migrations.hybrid.name',
      descriptionKey: 'system_migration:migrations.hybrid.description',
      resultKey: 'system_migration:migrations.hybrid.result',
      progressSteps: [{ key: 'scan', labelKey: 'system_migration:migrations.hybrid.scan' }],
      run: async (context) => {
        await context.reportProgress({ key: 'scan', status: SystemMigrationStatusEnum.running });
        let checkpoint = await context.getCheckpoint(checkpointSchema);
        if (!checkpoint) {
          checkpoint = await runInTransaction(
            async (tx) => {
              const session = bridgeDbSessionToClientSession(tx);
              if (!session) throw new Error('Missing MongoDB transaction session');
              await businessCollection().insertOne(
                { _id: 'batch-1', runId: context.runId },
                { session }
              );
              await context.saveCheckpoint({ completed: 1 }, tx);
              return { completed: 1 };
            },
            { dialect: 'mongo' }
          );
        }
        if (checkpoint.completed === 1) {
          batchTwoAttempts += 1;
          if (batchTwoAttempts === 1) {
            await context.reportFailedRecords([
              {
                stageKey: 'scan',
                data: { id: 'bad-row' },
                reason: { message: 'bad source row' }
              }
            ]);
          }
          await runInTransaction(
            async (tx) => {
              const session = bridgeDbSessionToClientSession(tx);
              if (!session) throw new Error('Missing MongoDB transaction session');
              await businessCollection().insertOne(
                { _id: 'batch-2', runId: context.runId },
                { session }
              );
              await context.saveCheckpoint({ completed: 2 }, tx);
              if (batchTwoAttempts === 1) {
                throw new Error('simulated batch 2 failure');
              }
            },
            { dialect: 'mongo' }
          );
          checkpoint = { completed: 2 };
        }
        await context.reportProgress({ key: 'scan', status: SystemMigrationStatusEnum.succeeded });
        return { completed: checkpoint.completed };
      }
    };

    const runner = createSystemMigrationRunner({
      migrations: [migration],
      timing: {
        scanIntervalMs: 10,
        heartbeatIntervalMs: 100,
        leaseDurationMs: 5_000,
        blockingPollIntervalMs: 10,
        delayMs: 0
      },
      logger: createLogger()
    });

    try {
      await runner.start();
      await runner.tick();
      expect(
        await getSystemMigrationStateCollection().findOne({ _id: MIGRATION_ID })
      ).toMatchObject({ status: SystemMigrationStatusEnum.waiting });

      await startManualSystemMigration(MIGRATION_ID, [migration]);
      await runner.tick();

      const failedBusinessDocs = await businessCollection().find({}).sort({ _id: 1 }).toArray();
      expect(failedBusinessDocs).toEqual([{ _id: 'batch-1', runId: expect.any(String) }]);
      expect(
        await getSystemMigrationStateCollection().findOne({ _id: MIGRATION_ID })
      ).toMatchObject({
        status: SystemMigrationStatusEnum.failed,
        checkpoint: { completed: 1 },
        lastError: expect.objectContaining({ message: 'simulated batch 2 failure' })
      });
      const failedRecords = await getSystemMigrationFailedRecordCollection()
        .find({ migrationId: MIGRATION_ID })
        .toArray();
      expect(failedRecords).toHaveLength(1);
      expect(failedRecords[0]).toMatchObject({
        stageKey: 'scan',
        data: { id: 'bad-row' },
        reason: { message: 'bad source row' }
      });

      const list = await getSystemMigrationList([migration]);
      expect(list.migrations[0]).toMatchObject({
        id: MIGRATION_ID,
        status: SystemMigrationStatusEnum.failed,
        failedRecordCount: 1,
        progress: [expect.objectContaining({ key: 'scan', failedRecordCount: 1 })]
      });
      await expect(
        getSystemMigrationFailedRecords({
          migrationId: MIGRATION_ID,
          stageKey: 'scan',
          migrations: [migration]
        })
      ).resolves.toEqual({
        migrationId: MIGRATION_ID,
        stageKey: 'scan',
        failedRecords: [
          {
            stageKey: 'scan',
            data: { id: 'bad-row' },
            reason: { message: 'bad source row' }
          }
        ]
      });

      await retrySystemMigration(MIGRATION_ID, [migration]);
      await runner.tick();

      const committedBusinessDocs = await businessCollection().find({}).sort({ _id: 1 }).toArray();
      expect(committedBusinessDocs).toHaveLength(2);
      expect(committedBusinessDocs.map(({ _id }) => _id)).toEqual(['batch-1', 'batch-2']);
      expect(committedBusinessDocs[0]?.runId).not.toBe(committedBusinessDocs[1]?.runId);
      expect(
        await getSystemMigrationStateCollection().findOne({ _id: MIGRATION_ID })
      ).toMatchObject({
        status: SystemMigrationStatusEnum.succeeded,
        checkpoint: { completed: 2 },
        result: { completed: 2 }
      });
      expect(
        await getSystemMigrationFailedRecordCollection().countDocuments({
          migrationId: MIGRATION_ID
        })
      ).toBe(0);
      expect(runtimeProbe.getOceanBaseAccessCount()).toBe(0);
    } finally {
      runner.stop();
      await getSystemMigrationStateCollection().deleteMany({ _id: MIGRATION_ID });
      await getSystemMigrationFailedRecordCollection().deleteMany({ migrationId: MIGRATION_ID });
      await businessCollection().deleteMany({});
    }
  });

  it('routes mixed primary and legacy registry tasks to their own stores for dependencies, list counts and retries', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1'
        );
      }
      return;
    }

    await closeDbRuntime();
    const tables = ['system_migration_states', 'system_migration_failed_records'] as const;
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables,
      ddls: selectCoreOceanBaseDdls(tables),
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    const migrationIds = [MIXED_LEGACY_ID, MIXED_PRIMARY_ID, MIXED_DEPENDENT_ID];
    const clearMongoMigrationRows = async () => {
      await getSystemMigrationStateCollection().deleteMany({ _id: { $in: migrationIds } });
      await getSystemMigrationFailedRecordCollection().deleteMany({
        migrationId: { $in: migrationIds }
      });
    };
    await clearMongoMigrationRows();

    let legacyAttempts = 0;
    let primaryAttempts = 0;
    const legacyTask: SystemMigration = {
      id: MIXED_LEGACY_ID,
      version: '4.19.0',
      requiresLegacyMongo: true,
      manual: true,
      nameKey: 'system_migration:migrations.hybridMixedLegacy.name',
      descriptionKey: 'system_migration:migrations.hybridMixedLegacy.description',
      resultKey: 'system_migration:migrations.hybridMixedLegacy.result',
      progressSteps: [
        { key: 'run', labelKey: 'system_migration:migrations.hybridMixedLegacy.run' }
      ],
      run: async (context) => {
        legacyAttempts += 1;
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.running });
        if (legacyAttempts === 1) {
          await context.reportFailedRecords([
            { stageKey: 'run', data: { id: 'legacy-bad-1' }, reason: { message: 'bad 1' } },
            { stageKey: 'run', data: { id: 'legacy-bad-2' }, reason: { message: 'bad 2' } }
          ]);
          throw new Error('legacy first attempt failed');
        }
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.succeeded });
      }
    };
    const primaryTask: SystemMigration = {
      id: MIXED_PRIMARY_ID,
      version: '4.19.0',
      manual: true,
      nameKey: 'system_migration:migrations.hybridMixedPrimary.name',
      descriptionKey: 'system_migration:migrations.hybridMixedPrimary.description',
      resultKey: 'system_migration:migrations.hybridMixedPrimary.result',
      progressSteps: [
        { key: 'run', labelKey: 'system_migration:migrations.hybridMixedPrimary.run' }
      ],
      run: async (context) => {
        primaryAttempts += 1;
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.running });
        if (primaryAttempts === 1) {
          await context.reportFailedRecords([
            { stageKey: 'run', data: { id: 'primary-bad-1' }, reason: { message: 'bad 1' } }
          ]);
          throw new Error('primary first attempt failed');
        }
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.succeeded });
      }
    };
    const dependentTask: SystemMigration = {
      id: MIXED_DEPENDENT_ID,
      version: '4.19.0',
      manual: true,
      dependsOn: [MIXED_LEGACY_ID, MIXED_PRIMARY_ID],
      nameKey: 'system_migration:migrations.hybridMixedDependent.name',
      descriptionKey: 'system_migration:migrations.hybridMixedDependent.description',
      resultKey: 'system_migration:migrations.hybridMixedDependent.result',
      progressSteps: [
        { key: 'run', labelKey: 'system_migration:migrations.hybridMixedDependent.run' }
      ],
      run: async (context) => {
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.running });
        await context.reportProgress({ key: 'run', status: SystemMigrationStatusEnum.succeeded });
      }
    };
    const registry = [legacyTask, primaryTask, dependentTask];
    const runner = createSystemMigrationRunner({
      migrations: registry,
      timing: {
        scanIntervalMs: 10,
        heartbeatIntervalMs: 100,
        leaseDurationMs: 5_000,
        blockingPollIntervalMs: 10,
        delayMs: 0
      },
      logger: createLogger()
    });

    try {
      const initialList = await getSystemMigrationList(registry);
      expect(initialList.migrations.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: MIXED_LEGACY_ID, status: SystemMigrationStatusEnum.waiting },
        { id: MIXED_PRIMARY_ID, status: SystemMigrationStatusEnum.waiting },
        { id: MIXED_DEPENDENT_ID, status: SystemMigrationStatusEnum.waiting }
      ]);
      expect(
        (
          await getSystemMigrationStateCollection()
            .find({ _id: { $in: migrationIds } })
            .toArray()
        ).map(({ _id }) => _id)
      ).toEqual([MIXED_LEGACY_ID]);
      expect(
        (await injectRepo(SystemMigrationStateRepoToken).findByIds({ migrationIds }))
          .map(({ _id }) => _id)
          .sort()
      ).toEqual([MIXED_PRIMARY_ID, MIXED_DEPENDENT_ID].sort());

      await runner.start();
      await runner.tick();
      await startManualSystemMigration(MIXED_LEGACY_ID, registry);
      await startManualSystemMigration(MIXED_PRIMARY_ID, registry);

      // 前置任务尚未成功时，依赖校验同时读取旧库与主库状态后阻断。
      await expect(startManualSystemMigration(MIXED_DEPENDENT_ID, registry)).rejects.toMatchObject({
        name: 'UserError',
        message: 'system_migration:prerequisite_not_succeeded'
      });

      await runner.tick();

      const failedList = await getSystemMigrationList(registry);
      expect(
        failedList.migrations.map(({ id, status, failedRecordCount }) => ({
          id,
          status,
          failedRecordCount
        }))
      ).toEqual([
        {
          id: MIXED_LEGACY_ID,
          status: SystemMigrationStatusEnum.failed,
          failedRecordCount: 2
        },
        {
          id: MIXED_PRIMARY_ID,
          status: SystemMigrationStatusEnum.failed,
          failedRecordCount: 1
        },
        {
          id: MIXED_DEPENDENT_ID,
          status: SystemMigrationStatusEnum.waiting,
          failedRecordCount: 0
        }
      ]);
      expect(
        await getSystemMigrationFailedRecordCollection().countDocuments({
          migrationId: { $in: migrationIds }
        })
      ).toBe(2);
      await expect(
        getSystemMigrationFailedRecords({
          migrationId: MIXED_LEGACY_ID,
          stageKey: 'run',
          migrations: registry
        })
      ).resolves.toMatchObject({ failedRecords: [{}, {}] });
      await expect(
        injectRepo(SystemMigrationFailedRecordRepoToken).countByMigrationIdsAndStage({
          migrationIds
        })
      ).resolves.toEqual([{ migrationId: MIXED_PRIMARY_ID, stageKey: 'run', count: 1 }]);
      expect(
        (
          await getSystemMigrationStateCollection()
            .find({ _id: { $in: migrationIds } })
            .toArray()
        ).map(({ _id }) => _id)
      ).toEqual([MIXED_LEGACY_ID]);
      expect(
        (await injectRepo(SystemMigrationStateRepoToken).findByIds({ migrationIds }))
          .map(({ _id }) => _id)
          .sort()
      ).toEqual([MIXED_PRIMARY_ID, MIXED_DEPENDENT_ID].sort());

      await retrySystemMigration(MIXED_LEGACY_ID, registry);
      await retrySystemMigration(MIXED_PRIMARY_ID, registry);
      expect(
        (await getSystemMigrationStateCollection().findOne({ _id: MIXED_LEGACY_ID }))?.status
      ).toBe(SystemMigrationStatusEnum.pending);
      const statesAfterRetry = await injectRepo(SystemMigrationStateRepoToken).findByIds({
        migrationIds
      });
      expect(statesAfterRetry.find(({ _id }) => _id === MIXED_PRIMARY_ID)?.status).toBe(
        SystemMigrationStatusEnum.pending
      );
      expect(statesAfterRetry.find(({ _id }) => _id === MIXED_LEGACY_ID)).toBeUndefined();
      await expect(startManualSystemMigration(MIXED_DEPENDENT_ID, registry)).rejects.toMatchObject({
        name: 'UserError',
        message: 'system_migration:prerequisite_not_succeeded'
      });

      await runner.tick();
      expect(
        await getSystemMigrationFailedRecordCollection().countDocuments({
          migrationId: { $in: migrationIds }
        })
      ).toBe(0);
      await expect(
        injectRepo(SystemMigrationFailedRecordRepoToken).countByMigrationIdsAndStage({
          migrationIds
        })
      ).resolves.toEqual([]);

      // 前置任务分别在旧库与主库成功后放行依赖任务，并将其状态与执行落到主库。
      await startManualSystemMigration(MIXED_DEPENDENT_ID, registry);
      expect(
        (await getSystemMigrationStateCollection().findOne({ _id: MIXED_DEPENDENT_ID }))?.status
      ).toBeUndefined();
      await runner.tick();

      const finalList = await getSystemMigrationList(registry);
      expect(
        finalList.migrations.map(({ id, status, failedRecordCount }) => ({
          id,
          status,
          failedRecordCount
        }))
      ).toEqual([
        {
          id: MIXED_LEGACY_ID,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0
        },
        {
          id: MIXED_PRIMARY_ID,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0
        },
        {
          id: MIXED_DEPENDENT_ID,
          status: SystemMigrationStatusEnum.succeeded,
          failedRecordCount: 0
        }
      ]);
      expect(
        (
          await getSystemMigrationStateCollection()
            .find({ _id: { $in: migrationIds } })
            .toArray()
        ).map(({ _id }) => _id)
      ).toEqual([MIXED_LEGACY_ID]);
      expect(
        (await injectRepo(SystemMigrationStateRepoToken).findByIds({ migrationIds }))
          .map(({ _id }) => _id)
          .sort()
      ).toEqual([MIXED_PRIMARY_ID, MIXED_DEPENDENT_ID].sort());
    } finally {
      runner.stop();
      await runner.tick();
      await clearMongoMigrationRows();
      await harness.close();
    }
  }, 120_000);
});
