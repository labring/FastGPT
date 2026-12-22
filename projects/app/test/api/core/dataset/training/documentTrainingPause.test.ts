import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import insertImagesHandler from '@/pages/api/core/dataset/data/insertImages';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import detailHandler from '@/pages/api/core/dataset/collection/detail';
import updateTrainingHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetTrainingPauseRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { TeamPointCache } from '@fastgpt/dal/redis/caches/teamPoint';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamSubscriptionRepoToken } from '@fastgpt/dal/db/repos/teamSubscription/repo';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { multer } from '@fastgpt/service/common/file/multer';
import * as s3Utils from '@fastgpt/service/common/s3/utils';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  countDatasetDataDocs,
  findDatasetDataDocs,
  insertDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import {
  appendDatasetIndexTraining,
  appendDatasetQaTraining,
  getCollectionTrainingPauseIdentity
} from '@fastgpt/service/core/dataset/training/orchestration';
import {
  claimDatasetTrainingRun,
  lockDatasetTrainingCommit
} from '@fastgpt/service/core/dataset/training/mongo/progress';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import {
  pauseTeamDatasetTrainingRuns,
  resumeUnpaidDatasetTraining
} from '@fastgpt/service/core/dataset/training/runtime';
import {
  checkDatasetIndexLimit,
  checkTeamAIPoints
} from '@fastgpt/service/support/permission/teamLimit';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { Call } from '@test/utils/request';
import { subDays } from 'date-fns';
import { expect, it, vi } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
const teamLimitMocks = vi.hoisted(() => ({
  originalCheckDatasetIndexLimit: undefined as typeof checkDatasetIndexLimit | undefined
}));
vi.mock(import('@fastgpt/service/support/permission/teamLimit'), async (importOriginal) => {
  const original = await importOriginal();
  teamLimitMocks.originalCheckDatasetIndexLimit = original.checkDatasetIndexLimit;
  return {
    ...original,
    checkTeamAIPoints: vi.fn(),
    checkDatasetIndexLimit: vi.fn((params) => original.checkDatasetIndexLimit(params))
  };
});

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;
const getDatasetCollectionsRaw = () =>
  connectionMongo.connection.db!.collection('dataset_collections');

it.skipIf(!redisUrl)(
  'retains paused QA items and indexed data after 30 days for both paused_unpaid and paused_capacity',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    vi.mocked(checkTeamAIPoints).mockRejectedValue(TeamErrEnum.aiPointsNotEnough);
    vi.mocked(checkDatasetIndexLimit).mockRejectedValue(TeamErrEnum.datasetSizeNotEnough);

    const createPausedDocument = async (
      status: 'paused_unpaid' | 'paused_capacity',
      pausedAt: Date
    ) => {
      const { scope, root } = await createDatasetCollectionFixture();
      const usageId = String(new Types.ObjectId());
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        {
          $set: {
            training: {
              status,
              pausedAt,
              usageId,
              revision: 1
            }
          }
        }
      );
      await datasetQaTrainingService.createMany({
        items: [
          {
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            tmbId: String(root.tmbId),
            q: 'Pending QA source',
            status: 'active'
          },
          {
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            tmbId: String(root.tmbId),
            q: 'Failed QA source',
            status: 'error',
            errorMsg: 'failed'
          }
        ]
      });
      await insertDatasetDataDoc({ ...scope, tmbId: root.tmbId, q: 'Previously indexed' });
      return {
        scope,
        usageId,
        detail: () => Call(detailHandler, { auth: root, query: { id: scope.collectionId } })
      };
    };

    try {
      const unpaid = await createPausedDocument('paused_unpaid', subDays(new Date(), 31));
      const capacity = await createPausedDocument('paused_capacity', subDays(new Date(), 31));
      await reconcileDatasetTrainingDocuments();

      for (const [doc, status] of [
        [unpaid, 'paused_unpaid'],
        [capacity, 'paused_capacity']
      ] as const) {
        expect(await doc.detail()).toMatchObject({
          code: 200,
          data: {
            finalErrorAmount: 2,
            slowestTrainingStatus: CollectionTrainingStatusEnum.error,
            pausedStatus: status
          }
        });
        expect(
          await datasetQaTrainingService.count({
            teamId: String(doc.scope.teamId),
            datasetId: String(doc.scope.datasetId),
            collectionId: String(doc.scope.collectionId)
          })
        ).toBe(2);
        expect(await countDatasetDataDocs(doc.scope)).toBe(1);
        expect(
          await injectRepo(DatasetCollectionRepoToken).findById({ id: doc.scope.collectionId })
        ).toMatchObject({
          training: { status, usageId: doc.usageId }
        });
      }
    } finally {
      vi.mocked(checkTeamAIPoints).mockReset();
      vi.mocked(checkDatasetIndexLimit).mockImplementation((params) =>
        teamLimitMocks.originalCheckDatasetIndexLimit!(params)
      );
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'preserves the paused round and points cache when an append rolls back',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const cache = new TeamPointCache();
    try {
      const { scope } = await createDatasetCollectionFixture();
      const { llm, embedding } = getModelTestDefaults();
      if (!llm || !embedding) throw new Error('Default test models are not initialized');
      const input = { ...scope, vectorModelId: embedding.modelId, agentModelId: llm.modelId };
      await appendDatasetIndexTraining({ ...input, data: [{ q: 'Previously paused chunk' }] });
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        { $set: { 'training.status': 'paused_unpaid', 'training.pausedAt': new Date() } }
      );
      const paused = await injectRepo(DatasetCollectionRepoToken).findById({
        id: scope.collectionId
      });
      if (!paused?.training) throw new Error('Expected a paused round');

      const cachedPoints = { totalPoints: 100, surplusPoints: 0 };
      await cache.set({ teamId: scope.teamId, ...cachedPoints });
      expect(await cache.get(scope.teamId)).toEqual(cachedPoints);

      const observedTrainingPause = getCollectionTrainingPauseIdentity(paused.training);
      if (!observedTrainingPause) throw new Error('Expected observed paused identity');
      const appendInput = {
        ...input,
        observedTrainingPause,
        teamPoints: { totalPoints: 100, usedPoints: 0 },
        data: [{ q: 'New chunk after balance refresh' }]
      };
      const rollback = new Error('Append transaction interrupted');
      await expect(
        runInTransaction(
          async (tx) => {
            expect(await appendDatasetIndexTraining(appendInput, tx)).toMatchObject({
              insertLen: 1
            });
            throw rollback;
          },
          { dialect: 'mongo' }
        )
      ).rejects.toBe(rollback);

      expect(await cache.get(scope.teamId)).toEqual(cachedPoints);
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
          ?.training
      ).toEqual(paused.training);
      expect(await countDatasetDataDocs(scope)).toBe(1);

      expect(await appendDatasetIndexTraining(appendInput)).toMatchObject({ insertLen: 1 });
      expect(await cache.get(scope.teamId)).toBeUndefined();
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toMatchObject({
        training: { status: 'active', usageId: paused.training.usageId }
      });
      expect(await countDatasetDataDocs(scope)).toBe(2);
    } finally {
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'recovers a paid pause in reconciliation after the payment wake fails',
  async () => {
    const redis = await openTrainingQueue(redisUrl);

    try {
      const { scope } = await createDatasetCollectionFixture();
      const usageId = String(new Types.ObjectId());
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        {
          $set: {
            training: {
              status: 'paused_unpaid',
              pausedAt: subDays(new Date(), 31),
              usageId,
              revision: 1
            }
          }
        }
      );
      await datasetQaTrainingService.createMany({
        items: [
          {
            teamId: String(scope.teamId),
            tmbId: String(scope.tmbId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            q: 'Pending QA source'
          }
        ]
      });

      vi.mocked(checkTeamAIPoints).mockRejectedValueOnce(new Error('Balance read interrupted'));
      await expect(
        resumeUnpaidDatasetTraining({ teamId: scope.teamId, refreshBalance: true })
      ).rejects.toThrow('Balance read interrupted');

      await reconcileDatasetTrainingDocuments();
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toMatchObject({
        training: { status: 'active', usageId }
      });
      expect(checkTeamAIPoints).toHaveBeenLastCalledWith(scope.teamId, { refreshBalance: true });
      expect(
        await datasetQaTrainingService.count({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId)
        })
      ).toBe(1);
      expect(
        await datasetTrainingMQService.getQueue().getDeduplicationJobId(scope.collectionId)
      ).toEqual(expect.any(String));
    } finally {
      vi.mocked(checkTeamAIPoints).mockReset();
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'resumes an unpaid document through manual retry when the balance is sufficient',
  async () => {
    const redis = await openTrainingQueue(redisUrl);

    try {
      const { scope, root } = await createDatasetCollectionFixture();
      const usageId = String(new Types.ObjectId());
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        {
          $set: {
            training: { status: 'paused_unpaid', pausedAt: new Date(), usageId, revision: 1 }
          }
        }
      );
      const [qa] = await datasetQaTrainingService.createMany({
        items: [
          {
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(scope.collectionId),
            tmbId: String(root.tmbId),
            q: 'Pending QA source',
            status: 'active'
          }
        ]
      });

      expect(
        await Call(updateTrainingHandler, { auth: root, body: { dataId: String(qa._id) } })
      ).toMatchObject({ code: 200 });
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toMatchObject({
        training: { status: 'active', usageId }
      });
      expect(
        (await datasetTrainingMQService.getQueue().getJobs(['waiting', 'prioritized']))
          .filter((job) => job.data.collectionId === scope.collectionId)
          .map((job) => job.data)
      ).toEqual([{ collectionId: scope.collectionId }]);
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
          ?.training
      ).not.toHaveProperty('pausedAt');
    } finally {
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl).each([
  { entry: 'pushData', paid: true },
  { entry: 'insertImages', paid: true },
  { entry: 'insertImages', paid: false }
])(
  'enqueues $entry with the committed document state after a balance check (paid: $paid)',
  async ({ entry, paid }) => {
    const redis = await openTrainingQueue(redisUrl);
    const balance = vi.mocked(checkTeamAIPoints);
    const { commercial } = getTestInstanceConfig();
    const previousSubPlans = commercial.subPlans;
    balance.mockReset();
    try {
      commercial.subPlans = { standard: {} };
      const { root, scope } = await createDatasetCollectionFixture();
      const { llm, embedding } = getModelTestDefaults();
      if (!llm || !embedding) throw new Error('Default test models are not initialized');
      const vlm = {
        ...llm,
        modelId: '507f1f77bcf86cd799439026',
        model: 'append-paused-document-vlm',
        name: 'append-paused-document-vlm',
        config: { ...llm.config, vision: true }
      };
      addModelTestModel(vlm);
      await injectRepo(DatasetRepoToken).updateEmbeddingModel({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        vectorModelId: embedding.modelId
      });
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: scope.datasetId,
        data: { agentModelId: llm.modelId, vlmModelId: vlm.modelId }
      });
      await appendDatasetIndexTraining({
        ...scope,
        vectorModelId: embedding.modelId,
        agentModelId: llm.modelId,
        data: [{ q: 'Previously paused chunk' }]
      });
      const pausedAt = new Date();
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        { $set: { 'training.status': 'paused_unpaid', 'training.pausedAt': pausedAt } }
      );
      const paused = await injectRepo(DatasetCollectionRepoToken).findById({
        id: scope.collectionId
      });
      if (!paused?.training) throw new Error('Expected a paused round');
      const { usageId } = paused.training;
      await injectRepo(TeamSubscriptionRepoToken).updateFirstStandardPlanByTeam({
        teamId: scope.teamId,
        data: { surplusPoints: paid ? 100 : 0 }
      });

      const queue = datasetTrainingMQService.getQueue();
      const addBulk = queue.addBulk.bind(queue);
      const recordedState = vi.fn();
      const enqueue = vi.spyOn(queue, 'addBulk').mockImplementation(async (jobs) => {
        recordedState(
          (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
            ?.training
        );
        return addBulk(jobs);
      });

      if (entry === 'pushData') {
        expect(
          await Call(pushHandler, {
            auth: root,
            body: { collectionId: scope.collectionId, data: [{ q: 'New chunk after recharge' }] }
          })
        ).toMatchObject({ code: 200, data: { insertLen: 1 } });
      } else {
        expect(await appendImage()).toMatchObject({ code: 200 });
      }

      const round = (
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      )?.training;
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(balance).not.toHaveBeenCalled();
      expect(recordedState).toHaveBeenCalledExactlyOnceWith(round);
      expect(round).toMatchObject({ status: paid ? 'active' : 'paused_unpaid', usageId });
      expect(round?.pausedAt).toEqual(paid ? undefined : pausedAt);
      expect(await countDatasetDataDocs(scope)).toBe(2);
      expect(await queue.getDeduplicationJobId(scope.collectionId)).toEqual(expect.any(String));

      if (entry === 'pushData') {
        await initDatasetTrainingWorker();
        await vi.waitFor(
          async () => {
            const indexed = await findDatasetDataDocs(scope, { sort: { _id: 1 } });
            expect(indexed.map(({ q, indexes }) => ({ q, size: indexes?.length ?? 0 }))).toEqual([
              { q: 'Previously paused chunk', size: 1 },
              { q: 'New chunk after recharge', size: 1 }
            ]);
            expect(
              (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
                ?.training
            ).toBeUndefined();
          },
          { timeout: 8_000 }
        );
      }

      async function appendImage() {
        const directory = await mkdtemp(join(tmpdir(), 'fastgpt-paused-document-'));
        const filename = 'image.png';
        const path = join(directory, filename);
        const buffer = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64'
        );
        const parse = vi.spyOn(multer, 'resolveMultipleFormData').mockResolvedValueOnce({
          data: { collectionId: scope.collectionId },
          fileMetadata: [
            {
              fieldname: 'file',
              originalname: filename,
              encoding: '7bit',
              mimetype: 'image/png',
              size: buffer.length,
              destination: directory,
              filename,
              path,
              buffer,
              stream: Readable.from(buffer)
            }
          ]
        });
        const upload = vi
          .spyOn(s3Utils, 'uploadImage2S3Bucket')
          .mockImplementationOnce(async (_bucket, { uploadKey }) => uploadKey);
        try {
          await writeFile(path, buffer);
          return await Call(insertImagesHandler, { auth: root });
        } finally {
          parse.mockRestore();
          upload.mockRestore();
          await rm(directory, { recursive: true, force: true });
        }
      }
    } finally {
      commercial.subPlans = previousSubPlans;
      balance.mockReset();
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'keeps a newer same-status team pause decision when normal pushData admits against a stale balance read',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const { commercial } = getTestInstanceConfig();
    const previousSubPlans = commercial.subPlans;
    try {
      commercial.subPlans = { standard: {} };
      const { root, scope } = await createDatasetCollectionFixture();
      const { llm, embedding } = getModelTestDefaults();
      if (!llm || !embedding) throw new Error('Default test models are not initialized');
      await injectRepo(DatasetRepoToken).updateEmbeddingModel({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        vectorModelId: embedding.modelId
      });
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: scope.datasetId,
        data: { agentModelId: llm.modelId }
      });
      await appendDatasetIndexTraining({
        ...scope,
        vectorModelId: embedding.modelId,
        agentModelId: llm.modelId,
        data: [{ q: 'Previously paused chunk' }]
      });
      const oldPausedAt = new Date('2026-12-22T02:00:00.000Z');
      const newerPausedAt = new Date('2026-12-22T03:00:00.000Z');
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        { $set: { 'training.status': 'paused_unpaid', 'training.pausedAt': oldPausedAt } }
      );
      await injectRepo(TeamSubscriptionRepoToken).updateFirstStandardPlanByTeam({
        teamId: scope.teamId,
        data: { surplusPoints: 100 }
      });
      const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
      expect(
        await pauseRepo.setTeamTrainingPause({
          teamId: scope.teamId,
          status: 'paused_unpaid',
          pausedAt: oldPausedAt
        })
      ).toEqual({ status: 'paused_unpaid', pausedAt: oldPausedAt, version: 1 });

      // 入口先读取到充足余额，随后另一请求登记 03:00 同原因 v2，普通追加事务才执行。
      vi.mocked(checkDatasetIndexLimit).mockImplementationOnce(async (params) => {
        const points = await teamLimitMocks.originalCheckDatasetIndexLimit!(params);
        expect(
          await pauseRepo.setTeamTrainingPause({
            teamId: scope.teamId,
            status: 'paused_unpaid',
            pausedAt: newerPausedAt
          })
        ).toEqual({ status: 'paused_unpaid', pausedAt: newerPausedAt, version: 2 });
        return points;
      });

      expect(
        await Call(pushHandler, {
          auth: root,
          body: { collectionId: scope.collectionId, data: [{ q: 'New chunk after stale balance' }] }
        })
      ).toMatchObject({ code: 200, data: { insertLen: 1 } });

      const newerDecision = {
        status: 'paused_unpaid',
        pausedAt: newerPausedAt,
        version: 2
      } as const;
      expect(await pauseRepo.findTeamTrainingPause({ teamId: scope.teamId })).toEqual(
        newerDecision
      );
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
          ?.training
      ).toMatchObject({
        status: 'paused_unpaid',
        pausedAt: oldPausedAt,
        usageId: expect.any(String)
      });
      expect(
        await lockDatasetTrainingCommit({
          teamId: scope.teamId,
          datasetId: scope.datasetId
        })
      ).toBe(false);
    } finally {
      commercial.subPlans = previousSubPlans;
      vi.mocked(checkDatasetIndexLimit).mockImplementation((params) =>
        teamLimitMocks.originalCheckDatasetIndexLimit!(params)
      );
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl).each([
  { trainingType: 'chunk', label: 'index' },
  { trainingType: 'qa', label: 'qa' }
] as const)(
  'keeps a freshly paused collection paused when normal append admits against stale quota after a newer pause drained and cleared ($label)',
  async ({ trainingType }) => {
    const redis = await openTrainingQueue(redisUrl);
    const { commercial } = getTestInstanceConfig();
    const previousSubPlans = commercial.subPlans;
    const balance = vi.mocked(checkTeamAIPoints);
    balance.mockReset();
    try {
      commercial.subPlans = { standard: {} };
      const { root, scope } = await createDatasetCollectionFixture();
      const { llm, embedding } = getModelTestDefaults();
      if (!llm || !embedding) throw new Error('Default test models are not initialized');
      await injectRepo(DatasetRepoToken).updateEmbeddingModel({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        vectorModelId: embedding.modelId
      });
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: scope.datasetId,
        data: { agentModelId: llm.modelId }
      });
      if (trainingType === 'qa') {
        await appendDatasetQaTraining({
          ...scope,
          vectorModelId: embedding.modelId,
          agentModelId: llm.modelId,
          agentModel: llm,
          data: [{ q: 'Existing target QA source' }]
        });
      } else {
        await appendDatasetIndexTraining({
          ...scope,
          vectorModelId: embedding.modelId,
          agentModelId: llm.modelId,
          data: [{ q: 'Existing target index chunk' }]
        });
      }
      const originalTraining = (
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      )?.training;
      if (!originalTraining?.usageId) throw new Error('Expected active training round');
      const [triggered] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: scope.teamId,
            tmbId: scope.tmbId,
            datasetId: scope.datasetId,
            name: 'Pause trigger',
            nameSortKey: buildDatasetCollectionNameSortKey('Pause trigger'),
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'active',
              usageId: String(new Types.ObjectId()),
              revision: 1,
              runId: 'run-trigger'
            }
          }
        ]
      });
      await injectRepo(TeamSubscriptionRepoToken).updateFirstStandardPlanByTeam({
        teamId: scope.teamId,
        data: { surplusPoints: 100 }
      });
      const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
      const oldPausedAt = new Date('2026-12-22T02:00:00.000Z');
      expect(
        await pauseRepo.setTeamTrainingPause({
          teamId: scope.teamId,
          status: 'paused_unpaid',
          pausedAt: oldPausedAt
        })
      ).toEqual({ status: 'paused_unpaid', pausedAt: oldPausedAt, version: 1 });

      // 入口先读到 100 分；随后余额降为 0，另一文档经真实暂停入口完成 v2 清扫并清除团队决定。
      vi.mocked(checkDatasetIndexLimit).mockImplementationOnce(async (params) => {
        const points = await teamLimitMocks.originalCheckDatasetIndexLimit!(params);
        await injectRepo(TeamSubscriptionRepoToken).updateFirstStandardPlanByTeam({
          teamId: scope.teamId,
          data: { surplusPoints: 0 }
        });
        expect(
          await pauseTeamDatasetTrainingRuns({
            teamId: scope.teamId,
            run: { collectionId: String(triggered._id), runId: 'run-trigger' },
            status: 'paused_unpaid'
          })
        ).toBe(true);
        return points;
      });

      expect(
        await Call(pushHandler, {
          auth: root,
          body: {
            collectionId: scope.collectionId,
            trainingType,
            data: [{ q: 'New chunk after stale quota' }]
          }
        })
      ).toMatchObject({ code: 200, data: { insertLen: 1 } });

      expect(await pauseRepo.findTeamTrainingPause({ teamId: scope.teamId })).toBeUndefined();
      const stateAfterDrain = await pauseRepo.findTeamTrainingPauseState({
        teamId: scope.teamId
      });
      expect(stateAfterDrain).toMatchObject({ version: 2 });
      expect(stateAfterDrain?.status).toBeUndefined();
      expect(stateAfterDrain?.pausedAt).toBeUndefined();
      expect(
        (await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId }))
          ?.training
      ).toMatchObject({
        status: 'paused_unpaid',
        pausedAt: expect.any(Date),
        usageId: originalTraining.usageId,
        revision: 3
      });
      expect(
        await claimDatasetTrainingRun({
          collectionId: scope.collectionId,
          runId: 'run-after-stale-quota'
        })
      ).toBeNull();
      if (trainingType === 'qa') {
        expect(
          await datasetQaTrainingService.count({
            teamId: scope.teamId,
            datasetId: scope.datasetId,
            collectionId: scope.collectionId
          })
        ).toBe(2);
      } else {
        expect(await countDatasetDataDocs(scope)).toBe(2);
      }
    } finally {
      commercial.subPlans = previousSubPlans;
      balance.mockReset();
      vi.mocked(checkDatasetIndexLimit).mockImplementation((params) =>
        teamLimitMocks.originalCheckDatasetIndexLimit!(params)
      );
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'retries failed items on resumed collections during dataset batch retry while keeping blocked collections paused',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    vi.mocked(checkDatasetIndexLimit).mockRejectedValue(TeamErrEnum.datasetSizeNotEnough);
    vi.mocked(checkTeamAIPoints).mockResolvedValue({ totalPoints: 100, usedPoints: 0 });

    try {
      const { scope, root } = await createDatasetCollectionFixture();
      const capacityUsageId = String(new Types.ObjectId());
      const unpaidUsageId = String(new Types.ObjectId());
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(scope.collectionId) },
        {
          $set: {
            training: {
              status: 'paused_capacity',
              pausedAt: new Date(),
              usageId: capacityUsageId,
              revision: 1,
              parse: { status: 'active' }
            }
          }
        }
      );
      const [unpaidCollection] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(scope.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(scope.datasetId),
            name: 'Resumable unpaid collection',
            nameSortKey: buildDatasetCollectionNameSortKey('Resumable unpaid collection'),
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'paused_unpaid',
              pausedAt: new Date(),
              usageId: unpaidUsageId,
              revision: 1
            }
          }
        ]
      });
      const [failedQa] = await datasetQaTrainingService.createMany({
        items: [
          {
            teamId: String(scope.teamId),
            datasetId: String(scope.datasetId),
            collectionId: String(unpaidCollection._id),
            tmbId: String(root.tmbId),
            q: 'Failed QA on unpaid collection',
            status: 'error',
            errorMsg: 'Transient LLM error'
          }
        ]
      });

      expect(
        await Call(updateTrainingHandler, {
          auth: root,
          body: { datasetId: scope.datasetId }
        })
      ).toMatchObject({ code: 200 });

      // 容量仍满的集合保持 paused_capacity；积分恢复的集合转为 active 且其失败 QA 也被重置入队。
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: scope.collectionId })
      ).toMatchObject({
        training: {
          status: 'paused_capacity',
          usageId: capacityUsageId,
          parse: { status: 'active' }
        }
      });
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: unpaidCollection._id })
      ).toMatchObject({
        training: { status: 'active', usageId: unpaidUsageId }
      });
      const retriedQa = await datasetQaTrainingService.findById({ id: String(failedQa._id) });
      expect(retriedQa).toMatchObject({ status: 'active' });
      expect(retriedQa?.errorMsg).toBeUndefined();
      expect(
        await datasetTrainingMQService
          .getQueue()
          .getDeduplicationJobId(String(unpaidCollection._id))
      ).toEqual(expect.any(String));
      expect(
        (await datasetTrainingMQService.getQueue().getDeduplicationJobId(scope.collectionId)) ??
          undefined
      ).toBeUndefined();
    } finally {
      vi.mocked(checkTeamAIPoints).mockReset();
      vi.mocked(checkDatasetIndexLimit).mockImplementation((params) =>
        teamLimitMocks.originalCheckDatasetIndexLimit!(params)
      );
      await redis.close();
    }
  }
);
