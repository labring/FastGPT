import { expect, it, vi } from 'vitest';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { LeaseCache } from '@fastgpt/dal/redis/caches/lease';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { trainingMigrationError } from '@/migration/tasks/4180/20261125_migrate_dataset_document_training/errors';
import { getMigrationStates } from '@/migration/entity';
import { createSystemMigrationRunner } from '@/migration/runner';
import { retrySystemMigration, startManualSystemMigration } from '@/migration/service';
import { systemMigrations } from '@/migration/registry';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import { getModelTestDefaults } from '@test/modelCache';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;
const migrationId = '20261125_migrate_dataset_document_training';

it.skipIf(!redisUrl)(
  'discards an in-flight training job before its read returns and resumes saved work after cutover',
  async () => {
    const redis = await openTrainingQueue(redisUrl);

    const db = connectionMongo.connection.db;
    const registered = systemMigrations.find(({ id }) => id === migrationId);
    const models = getModelTestDefaults();
    if (!db || !registered || !models.embedding?.modelId)
      throw new Error('Database, registered migration or embedding fixture is unavailable');
    const teamId = new Types.ObjectId();
    const tmbId = new Types.ObjectId();
    const datasetId = new Types.ObjectId();
    const collectionId = new Types.ObjectId();
    const expiredCollectionId = new Types.ObjectId();
    const unpaidTeamId = new Types.ObjectId();
    const unpaidTmbId = new Types.ObjectId();
    const unpaidDatasetId = new Types.ObjectId();
    const runningCollectionId = new Types.ObjectId();
    const waitingJobId = new Types.ObjectId();
    const legacySource = {
      _id: new Types.ObjectId(),
      teamId,
      tmbId,
      datasetId,
      collectionId,
      mode: 'parse',
      retryCount: 3
    };
    const expiredQa = {
      _id: new Types.ObjectId(),
      teamId: unpaidTeamId,
      tmbId: unpaidTmbId,
      datasetId: unpaidDatasetId,
      collectionId: expiredCollectionId,
      q: 'expired QA',
      status: 'active',
      chunkIndex: 0,
      createTime: new Date('2020-01-01'),
      updateTime: new Date('2020-01-01')
    };
    const collections = db.collection('dataset_collections');
    const qa = db.collection('dataset_qa_trainings');
    const received: string[] = [];
    const queue = datasetTrainingMQService.getQueue();
    const sourceText = 'The migrated source still trains through the document worker.';
    const runningSource = 'https://example.com/already-running-document';
    const resumedText = 'This result comes from the new processing job.';
    const activeRead = Promise.withResolvers<void>();
    let initialRead = true;
    let stoppedJobId: string | null | undefined;
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockImplementation(async ({ sourceId }) => {
        if (sourceId !== runningSource) return { rawText: sourceText };
        if (!initialRead) return { rawText: resumedText };
        initialRead = false;
        await activeRead.promise;
        return { rawText: 'This result belongs to the discarded job.' };
      });
    const balance = vi.spyOn(teamLimit, 'checkTeamAIPoints').mockImplementation(async (id) => {
      if (id === String(unpaidTeamId)) throw TeamErrEnum.aiPointsNotEnough;
    });

    const migrations = [
      {
        ...registered,
        run: (context: Parameters<typeof registered.run>[0]) =>
          registered.run({
            ...context,
            reportProgress: async (progress) => {
              await context.reportProgress(progress);
              if (progress.key === 'validation' && progress.status === 'running') {
                await datasetTrainingMQService.enqueueBatch([String(waitingJobId)]);
                expect(await queue.getJobCounts('paused')).toMatchObject({ paused: 1 });
                expect(await queue.getActiveCount()).toBe(0);
                if (!stoppedJobId) throw new Error('Expected a started Job');
                expect(await queue.getJobState(stoppedJobId)).toBe('failed');
                expect((await queue.getJob(stoppedJobId))?.failedReason).toBe(
                  trainingMigrationError('jobDiscardedForMigration')
                );
                expect(await collections.findOne({ _id: runningCollectionId })).not.toHaveProperty(
                  'training.runId'
                );
                await reconcileDatasetTrainingDocuments();
                expect(await qa.findOne({ _id: expiredQa._id })).toBeTruthy();
                expect(received).toEqual([]);
              }
            }
          })
      }
    ];
    const runner = createSystemMigrationRunner({ migrations });
    const leaseCalls = vi.spyOn(LeaseCache.prototype, 'withLease');

    try {
      const worker = await initDatasetTrainingWorker();
      worker.on('completed', ({ data }) => {
        received.push(data.collectionId);
      });
      await worker.waitUntilReady();
      await db.collection('datasets').insertMany([
        {
          _id: datasetId,
          teamId,
          tmbId,
          name: 'Migrated knowledge base',
          type: 'dataset',
          vectorModelId: models.embedding.modelId
        },
        {
          _id: unpaidDatasetId,
          teamId: unpaidTeamId,
          tmbId: unpaidTmbId,
          name: 'Unpaid knowledge base',
          type: 'dataset',
          vectorModelId: models.embedding.modelId
        }
      ]);
      await collections.insertMany([
        {
          _id: collectionId,
          teamId,
          tmbId,
          datasetId,
          type: 'link',
          name: 'Migrated document',
          rawLink: 'https://example.com/legacy-document',
          trainingType: 'chunk'
        },
        {
          _id: runningCollectionId,
          teamId,
          tmbId,
          datasetId,
          type: 'link',
          name: 'Already running document',
          rawLink: runningSource,
          trainingType: 'chunk',
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
            parse: { status: 'active' }
          }
        },
        {
          _id: expiredCollectionId,
          teamId: unpaidTeamId,
          tmbId: unpaidTmbId,
          datasetId: unpaidDatasetId,
          type: 'file',
          name: 'Expired document',
          training: {
            status: 'paused_unpaid',
            pausedAt: new Date('2020-01-01'),
            usageId: String(new Types.ObjectId()),
            revision: 1
          }
        }
      ]);
      await qa.insertOne(expiredQa);
      await db.collection('dataset_trainings').insertOne(legacySource);
      await datasetTrainingMQService.enqueueBatch([String(runningCollectionId)]);
      await vi.waitFor(() =>
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ sourceId: runningSource }))
      );
      stoppedJobId = await queue.getDeduplicationJobId(String(runningCollectionId));

      await runner.start();
      await runner.waitForBlockingMigrations();
      runner.startBackgroundMigrations();
      const { wake } = await new LeaseCache().withLease({
        key: 'datasetTrainingReconcile',
        label: 'test running reconciliation',
        ttlMs: 60_000,
        fn: async () => {
          await startManualSystemMigration(migrationId, migrations);
          const wake = runner.wake();
          await vi.waitFor(() =>
            expect(leaseCalls).toHaveBeenCalledWith(
              expect.objectContaining({ label: 'dataset document training migration' })
            )
          );
          expect(await queue.isPaused()).toBe(false);
          return { wake };
        }
      });

      await wake;
      expect((await getMigrationStates([migrationId]))[0]).toMatchObject({
        status: 'succeeded',
        result: { legacyTasks: 1, documents: 1, parse: 1 }
      });
      await expect(startManualSystemMigration(migrationId, migrations)).rejects.toThrow(
        'Only a waiting system migration can be started'
      );
      await expect(retrySystemMigration(migrationId, migrations)).rejects.toThrow(
        'Only a failed system migration can be retried'
      );
      expect(await db.collection('dataset_trainings').findOne({ _id: legacySource._id })).toEqual(
        legacySource
      );
      expect(await queue.isPaused()).toBe(false);
      if (!stoppedJobId) throw new Error('Expected a started Job');
      expect(await queue.getJobState(stoppedJobId)).toBe('failed');
      activeRead.resolve();

      await vi.waitFor(
        async () => {
          expect(received).toContain(String(waitingJobId));
          expect(received).toContain(String(collectionId));
          expect(await collections.findOne({ _id: collectionId })).not.toHaveProperty('training');
          expect(await db.collection('dataset_datas').findOne({ collectionId })).toMatchObject({
            q: sourceText,
            indexes: expect.arrayContaining([
              expect.objectContaining({ dataId: expect.any(String) })
            ])
          });
          expect(
            await db.collection('dataset_datas').findOne({ collectionId: runningCollectionId })
          ).toMatchObject({ q: resumedText });
          expect(await qa.findOne({ _id: expiredQa._id })).toBeNull();
        },
        { timeout: 10_000 }
      );
      expect(read).toHaveBeenCalledTimes(3);
      expect(
        await db.collection('dataset_datas').countDocuments({ collectionId: runningCollectionId })
      ).toBe(1);

      // 仅在隔离测试库演练验收后人工清理，Runner 的终态仍然不变。
      await db.collection('dataset_trainings').drop();
      await db.collection('migration_20261125_dataset_training_tasks').drop();
      await runner.wake();
      expect((await getMigrationStates([migrationId]))[0]).toMatchObject({ status: 'succeeded' });
      expect(await db.collection('dataset_datas').countDocuments({ collectionId })).toBe(1);
    } finally {
      runner.stop();
      activeRead.resolve();
      leaseCalls.mockRestore();
      await redis.close();
      read.mockRestore();
      balance.mockRestore();
    }
  }
);
