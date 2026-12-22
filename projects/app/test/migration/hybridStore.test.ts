import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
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
});
