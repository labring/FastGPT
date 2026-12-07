import { expect, it, vi } from 'vitest';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { findSystemMigrationState } from '@test/utils/systemMigrationFixture';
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
  'publishes prepared documents after both source stages while the queue and reconciliation keep running',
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
    const runningCollectionId = new Types.ObjectId();
    const unpaidTeamId = new Types.ObjectId();
    const unpaidTmbId = new Types.ObjectId();
    const unpaidDatasetId = new Types.ObjectId();
    const expiredCollectionId = new Types.ObjectId();
    const scope = { teamId, tmbId, datasetId, collectionId };
    const legacyParse = { ...scope, _id: new Types.ObjectId(), mode: 'parse', retryCount: 3 };
    const legacyChunk = {
      ...scope,
      _id: new Types.ObjectId(),
      mode: 'index',
      dataId: new Types.ObjectId(),
      retryCount: 3,
      q: 'A pending chunk from the legacy training table.'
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
    const chunks = db.collection('dataset_datas');
    const tasks = db.collection('dataset_trainings');
    const qa = db.collection('dataset_qa_trainings');
    const queue = datasetTrainingMQService.getQueue();
    const sourceText = 'The migrated source still trains through the document worker.';
    const runningSource = 'https://example.com/already-running-document';
    const runningText = 'This result comes from the existing training job.';
    const activeRead = Promise.withResolvers<void>();
    const received: string[] = [];
    let activeJobId: string | null | undefined;
    let activeRunId: string | undefined;
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockImplementation(async ({ sourceId }) => {
        if (sourceId !== runningSource) return { rawText: sourceText };
        await activeRead.promise;
        return { rawText: runningText };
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
              if (
                progress.key !== 'verifyPrepared' ||
                progress.status !== 'running' ||
                progress.current !== 0
              )
                return;

              // Both source stages committed. The migrated document remains invisible to cron.
              expect(await chunks.findOne({ _id: legacyChunk.dataId })).toMatchObject({
                indexStatus: 'index',
                q: legacyChunk.q
              });
              expect(await tasks.countDocuments({ documentTrainingMigrationId: migrationId })).toBe(
                2
              );
              expect(await collections.findOne({ _id: collectionId })).not.toHaveProperty(
                'training'
              );
              expect(await queue.isPaused()).toBe(false);
              if (!activeJobId || !activeRunId)
                throw new Error('Expected an in-flight training job');

              await reconcileDatasetTrainingDocuments();
              // 对账在迁移期间保持运行：会复检欠费暂停团队，且按现行策略保留待处理 QA 不按 30 天过期清理。
              expect(balance).toHaveBeenCalledWith(String(unpaidTeamId), { refreshBalance: true });
              expect(await qa.findOne({ _id: expiredQa._id })).toMatchObject({
                _id: expiredQa._id
              });
              expect(await queue.getDeduplicationJobId(String(collectionId))).toBeNull();
              expect(await queue.getJobState(activeJobId)).toBe('active');
              expect(await collections.findOne({ _id: runningCollectionId })).toHaveProperty(
                'training.runId',
                activeRunId
              );
              expect(received).toEqual([]);
            }
          })
      }
    ];
    const runner = createSystemMigrationRunner({ migrations });

    try {
      const worker = await initDatasetTrainingWorker();
      worker.on('completed', ({ data }) => received.push(data.collectionId));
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
      await chunks.insertOne({
        _id: legacyChunk.dataId,
        ...scope,
        q: legacyChunk.q,
        indexStatus: 'indexing',
        indexes: []
      });
      await tasks.insertMany([legacyParse, legacyChunk]);
      await datasetTrainingMQService.enqueueBatch([String(runningCollectionId)]);
      await vi.waitFor(() =>
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ sourceId: runningSource }))
      );
      activeJobId = await queue.getDeduplicationJobId(String(runningCollectionId));
      activeRunId = (await collections.findOne({ _id: runningCollectionId }))?.training?.runId;

      await runner.start();
      await runner.waitForBlockingMigrations();
      runner.startBackgroundMigrations();
      await startManualSystemMigration(migrationId, migrations);
      await runner.wake();

      expect(await findSystemMigrationState(migrationId)).toMatchObject({
        status: 'succeeded',
        result: {
          legacyTasks: 2,
          candidateData: 1,
          coveredData: 1,
          documents: 1,
          parse: 1,
          data: 1
        }
      });
      expect(await tasks.findOne({ _id: legacyParse._id })).toEqual({
        ...legacyParse,
        documentTrainingMigrationId: migrationId
      });
      expect(await queue.isPaused()).toBe(false);
      if (!activeJobId) throw new Error('Expected an in-flight training job');
      expect(await queue.getJobState(activeJobId)).toBe('active');
      activeRead.resolve();

      await vi.waitFor(
        async () => {
          expect(received).toContain(String(runningCollectionId));
          expect(received).toContain(String(collectionId));
          expect(await collections.findOne({ _id: collectionId })).not.toHaveProperty('training');
          expect(await chunks.findOne({ collectionId, q: sourceText })).toMatchObject({
            indexes: expect.arrayContaining([
              expect.objectContaining({ dataId: expect.any(String) })
            ])
          });
          expect(await chunks.findOne({ _id: legacyChunk.dataId })).toMatchObject({
            indexes: expect.arrayContaining([
              expect.objectContaining({ dataId: expect.any(String) })
            ])
          });
          expect(await chunks.findOne({ collectionId: runningCollectionId })).toMatchObject({
            q: runningText
          });
        },
        { timeout: 10_000 }
      );
      expect(read).toHaveBeenCalledTimes(2);
      await expect(startManualSystemMigration(migrationId, migrations)).rejects.toThrow(
        'Only a waiting system migration can be started'
      );
      await expect(retrySystemMigration(migrationId, migrations)).rejects.toThrow(
        'Only a failed system migration can be retried'
      );
    } finally {
      runner.stop();
      activeRead.resolve();
      try {
        await redis.close();
      } finally {
        read.mockRestore();
        balance.mockRestore();
      }
    }
  }
);
