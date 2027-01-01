import fileHandler from '@/pages/api/core/dataset/collection/create/fileId';
import linkHandler from '@/pages/api/core/dataset/collection/create/link';
import detailHandler from '@/pages/api/core/dataset/collection/detail';
import trainingDetailHandler from '@/pages/api/core/dataset/collection/trainingDetail';
import pushHandler from '@/pages/api/core/dataset/data/pushData';
import trainingErrorHandler from '@/pages/api/core/dataset/training/getTrainingError';
import retryHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import {
  datasetTrainingMQService,
  type DatasetTrainingJobData
} from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import type { Job } from '@fastgpt/dal/redis/bullmq/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { axios } from '@fastgpt/service/common/api/axios';
import { getLogger } from '@fastgpt/service/common/logger';
import * as stringUtils from '@fastgpt/service/common/string/utils';
import * as systemUtils from '@fastgpt/service/common/system/utils';
import {
  CollectionTrainingStatusEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetSourceReadTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as datasetMediaParse from '@fastgpt/service/core/dataset/mediaParse';
import * as usageController from '@fastgpt/service/support/wallet/usage/controller';
import * as datasetParseQueue from '@/service/core/dataset/queues/datasetParse';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  countDatasetDataDocs,
  findDatasetDataDocs,
  findOneDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import { getRootUser } from '@test/datas/users';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { createMockVectorsResponse, mockGetVectors } from '@test/mocks/core/ai/embedding';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { expect, it, vi, type MockInstance } from 'vitest';
import { openTrainingQueue } from '../../../../utils/datasetTrainingQueue';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.mock('@fastgpt/service/core/dataset/collection/mq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/dataset/collection/mq')>()),
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getFileMetadata: async () => ({ filename: 'source.txt' })
  })
}));

const sourceLink = 'https://example.com/document';
const getDatasetCollectionsRaw = () =>
  connectionMongo.connection.db!.collection('dataset_collections');

const createParseContext = async () => {
  const root = await getRootUser();
  const models = getModelTestDefaults();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Document training',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: models.embedding?.modelId,
      agentModelId: models.llm?.modelId
    }
  });
  const settings = {
    datasetId: String(dataset._id),
    trainingType: DatasetCollectionDataProcessModeEnum.chunk
  };
  const fileId = `dataset/${settings.datasetId}/source.txt`;
  const createFile = () => Call(fileHandler, { auth: root, body: { ...settings, fileId } });
  const createLink = (link = sourceLink) =>
    Call(linkHandler, { auth: root, body: { ...settings, link } });
  const detail = (id: string) => Call(detailHandler, { auth: root, query: { id } });
  return { root, dataset, fileId, createFile, createLink, detail };
};

it('reports a pending link parse without inserting a legacy parse task', async () => {
  const { createLink, detail } = await createParseContext();
  const created = await createLink();
  expect(created.code).toBe(200);
  expect(created.data).toMatchObject({
    collectionId: expect.any(String),
    results: { insertLen: 0 }
  });
  const { collectionId } = created.data;

  expect(await detail(collectionId)).toMatchObject({
    code: 200,
    data: {
      activeTrainingAmount: 1,
      slowestTrainingMode: TrainingModeEnum.parse,
      slowestTrainingStatus: CollectionTrainingStatusEnum.running
    }
  });
  expect(await countDatasetDataDocs({ collectionId })).toBe(0);
  expect(await countLegacyDatasetTrainingDocs({ collectionId })).toBe(0);
});

const redisUrl = process.env.FASTGPT_TEST_REDIS_URL;

it.skipIf(!redisUrl).each(['link', 'file'] as const)(
  'parses and indexes a %s through one document job',
  async (source) => {
    const redis = await openTrainingQueue(redisUrl);
    const rawText = 'The document contains searchable text for the team.';
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockResolvedValue({ title: source === 'link' ? 'Parsed document' : undefined, rawText });

    try {
      const { root, fileId, createFile, createLink, detail } = await createParseContext();
      const created = await (source === 'file' ? createFile() : createLink());
      expect(created.code).toBe(200);
      const { collectionId } = created.data;
      const queue = datasetTrainingMQService.getQueue();
      expect(
        (await queue.getJobs(['waiting', 'prioritized', 'active']))
          .filter((job) => job.data.collectionId === collectionId)
          .map((job) => job.data)
      ).toEqual([{ collectionId }]);

      await initDatasetTrainingWorker();
      await vi.waitFor(
        async () => {
          expect(await detail(collectionId)).toMatchObject({
            code: 200,
            data: {
              name: source === 'file' ? 'source.txt' : 'Parsed document',
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
          expect((await queue.getDeduplicationJobId(collectionId)) ?? undefined).toBeUndefined();
          expect(
            (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))?.training
          ).toBeUndefined();
        },
        { timeout: 10_000 }
      );
      const indexed = await findDatasetDataDocs({ collectionId });
      expect(indexed).toHaveLength(1);
      expect(indexed[0]).toMatchObject({
        q: rawText,
        indexes: expect.arrayContaining([expect.objectContaining({ dataId: expect.any(String) })])
      });
      expect(indexed[0].indexStatus).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          type:
            source === 'file'
              ? DatasetSourceReadTypeEnum.fileLocal
              : DatasetSourceReadTypeEnum.link,
          sourceId: source === 'file' ? fileId : sourceLink
        })
      );
      expect(
        await connectionMongo.connection.db
          ?.collection('usages')
          .countDocuments({ teamId: new Types.ObjectId(root.teamId) })
      ).toBe(1);
      expect(await countLegacyDatasetTrainingDocs({ collectionId })).toBe(0);
    } finally {
      read.mockRestore();
      await redis.close();
    }
  }
);

it.skipIf(!redisUrl)(
  'keeps an exhausted parse error and indexes data appended during parsing',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const parsing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockImplementation(async () => {
      parsing.resolve();
      await release.promise;
      throw new Error('Source cannot be read');
    });

    try {
      const { root, createLink, detail } = await createParseContext();
      const created = await createLink();
      expect(created.code).toBe(200);
      const { collectionId } = created.data;
      await initDatasetTrainingWorker();
      await parsing.promise;
      expect(
        await Call(trainingDetailHandler, { auth: root, query: { collectionId } })
      ).toMatchObject({
        code: 200,
        data: { queuedCounts: { parse: 0 }, trainingCounts: { parse: 1 } }
      });
      expect(
        await Call(pushHandler, {
          auth: root,
          body: {
            collectionId,
            trainingType: DatasetCollectionDataProcessModeEnum.chunk,
            data: [{ q: 'Independently appended text' }]
          }
        })
      ).toMatchObject({ code: 200, data: { insertLen: 1 } });
      release.resolve();

      const queue = datasetTrainingMQService.getQueue();
      await vi.waitFor(
        async () => {
          expect(await detail(collectionId)).toMatchObject({
            code: 200,
            data: { activeTrainingAmount: 0, finalErrorAmount: 1 }
          });
          expect(
            await Call(trainingDetailHandler, { auth: root, query: { collectionId } })
          ).toMatchObject({
            code: 200,
            data: {
              queuedCounts: { parse: 0 },
              trainingCounts: { parse: 0 },
              errorCounts: { parse: 1 }
            }
          });
          expect(
            await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })
          ).toMatchObject({
            training: { parse: { status: 'error', errorMsg: 'Source cannot be read' } }
          });
          const [data] = await findDatasetDataDocs({ collectionId });
          expect(data).toMatchObject({
            q: 'Independently appended text',
            indexes: expect.arrayContaining([
              expect.objectContaining({ dataId: expect.any(String) })
            ])
          });
          expect(data.indexStatus).toBeUndefined();
          expect(read).toHaveBeenCalledTimes(3);
          expect((await queue.getDeduplicationJobId(collectionId)) ?? undefined).toBeUndefined();
        },
        { timeout: 8000 }
      );
    } finally {
      release.resolve();
      read.mockRestore();
      await redis.close();
    }
  },
  15_000
);

it.skipIf(!redisUrl)(
  'picks up a parse retry in the current indexing job',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const indexing = Promise.withResolvers<void>();
    const rawText = 'Recovered link text for the same training job.';
    const read = vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({ rawText });
    mockGetVectors.mockClear().mockImplementationOnce(async ({ inputs }) => {
      await indexing.promise;
      return createMockVectorsResponse(inputs.map(({ input }) => input));
    });

    try {
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();
      const { root, createLink } = await createParseContext();
      const created = await createLink();
      expect(created.code).toBe(200);
      const { collectionId } = created.data;
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(collectionId) },
        { $set: { 'training.parse': { status: 'error', errorMsg: 'Previous parse failed' } } }
      );
      expect(
        await Call(pushHandler, {
          auth: root,
          body: { collectionId, data: [{ q: 'Manually appended chunk' }] }
        })
      ).toMatchObject({ code: 200, data: { insertLen: 1 } });
      const jobId = await queue.getDeduplicationJobId(collectionId);
      expect(jobId).toEqual(expect.any(String));
      const finished = vi.fn();
      const worker = await initDatasetTrainingWorker();
      worker.on('completed', (job) => finished(job.id, read.mock.calls.length));
      await queue.resume();

      await vi.waitFor(() => expect(mockGetVectors).toHaveBeenCalledOnce(), { timeout: 5000 });
      expect(read).not.toHaveBeenCalled();
      expect(
        await Call(retryHandler, { auth: root, body: { collectionId, dataId: collectionId } })
      ).toMatchObject({ code: 200 });
      expect(await queue.getDeduplicationJobId(collectionId)).toBe(jobId);
      indexing.resolve();

      await vi.waitFor(() => expect(finished).toHaveBeenCalledExactlyOnceWith(jobId, 1), {
        timeout: 8000
      });
      expect(await findOneDatasetDataDoc({ collectionId, q: rawText })).toMatchObject({
        indexes: [expect.objectContaining({ dataId: expect.any(String) })]
      });
      expect(mockGetVectors).toHaveBeenCalledTimes(2);
    } finally {
      indexing.resolve();
      read.mockRestore();
      await redis.close();
    }
  },
  15_000
);

it.skipIf(!redisUrl)(
  'pauses all active collections of a team with paused_capacity before reading sources and resumes once capacity recovers',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentMaxProcess;
    performance.documentMaxProcess = 1;
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockImplementation(async ({ teamId }) => ({
        title: `Parsed doc ${teamId}`,
        rawText: `Searchable text for ${teamId}.`
      }));
    let limitSpy: MockInstance<typeof teamLimit.checkDatasetIndexLimit> | undefined;
    let teamACapacityFull = true;

    try {
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();

      const teamA = await createParseContext();
      const teamB = await createParseContext();
      const [a1, a2, a3, b1] = await Promise.all([
        teamA.createLink('https://example.com/team-a-1'),
        teamA.createLink('https://example.com/team-a-2'),
        teamA.createLink('https://example.com/team-a-existing-error'),
        teamB.createLink('https://example.com/team-b-1')
      ]);
      expect(a1.code).toBe(200);
      expect(a2.code).toBe(200);
      expect(a3.code).toBe(200);
      expect(b1.code).toBe(200);

      // 已有显式解析失败的集合在团队容量暂停后必须保留原报错，且不被误标为容量暂停提示。
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(a3.data.collectionId) },
        { $set: { 'training.parse': { status: 'error', errorMsg: 'Previous parse error' } } }
      );

      limitSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockImplementation(async ({ teamId }) => {
          if (teamId === teamA.root.teamId && teamACapacityFull) {
            return Promise.reject(TeamErrEnum.datasetSizeNotEnough);
          }
          return { totalPoints: null, usedPoints: null };
        });

      await initDatasetTrainingWorker();
      await queue.resume();

      const expectedErrorMsg = getErrText(TeamErrEnum.datasetSizeNotEnough);
      await vi.waitFor(
        async () => {
          for (const collectionId of [a1.data.collectionId, a2.data.collectionId]) {
            expect(await teamA.detail(collectionId)).toMatchObject({
              code: 200,
              data: {
                activeTrainingAmount: 0,
                finalErrorAmount: 1,
                pausedStatus: 'paused_capacity'
              }
            });
            expect(
              await Call(trainingDetailHandler, { auth: teamA.root, query: { collectionId } })
            ).toMatchObject({
              code: 200,
              data: { errorCounts: { parse: 1 } }
            });
            expect(
              await Call(trainingErrorHandler, {
                auth: teamA.root,
                body: { collectionId, pageSize: 10, offset: 0 }
              })
            ).toMatchObject({
              code: 200,
              data: {
                total: 1,
                list: [{ _id: collectionId, errorMsg: expectedErrorMsg }]
              }
            });
            const doc = await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId });
            expect(doc?.training).toMatchObject({
              status: 'paused_capacity',
              parse: { status: 'active' }
            });
            expect(doc?.training?.pausedAt).toBeInstanceOf(Date);
            expect(doc?.training).not.toHaveProperty('runId');
            expect((await queue.getDeduplicationJobId(collectionId)) ?? undefined).toBeUndefined();
          }
          expect(await teamB.detail(b1.data.collectionId)).toMatchObject({
            code: 200,
            data: {
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
          expect(
            (await injectRepo(DatasetCollectionRepoToken).findById({ id: b1.data.collectionId }))
              ?.training
          ).toBeUndefined();
        },
        { timeout: 10_000 }
      );

      // 已有显式失败且无可执行工作的集合保持 active，保留原错误文案且不透出 pausedStatus。
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: a3.data.collectionId })
      ).toMatchObject({
        training: {
          status: 'active',
          parse: { status: 'error', errorMsg: 'Previous parse error' }
        }
      });
      const a3Detail = await teamA.detail(a3.data.collectionId);
      expect(a3Detail.data.pausedStatus).toBeUndefined();

      // Team A 仅首篇触发一次容量校验，第二篇直接短路跳过校验与原文读取。
      expect(
        limitSpy.mock.calls.filter(([args]) => args.teamId === teamA.root.teamId)
      ).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ teamId: teamB.root.teamId }));

      // 容量仍满时点击手动重试直接短路：不改状态、不入队、不触发 Worker 读取原文。
      expect(
        await Call(retryHandler, {
          auth: teamA.root,
          body: { collectionId: a1.data.collectionId, dataId: a1.data.collectionId }
        })
      ).toMatchObject({ code: 200 });
      expect(
        (await queue.getDeduplicationJobId(a1.data.collectionId)) ?? undefined
      ).toBeUndefined();
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: a1.data.collectionId })
      ).toMatchObject({
        training: { status: 'paused_capacity', parse: { status: 'active' } }
      });
      expect(read).toHaveBeenCalledTimes(1);

      // 扩容或释放空间后，周期对账自动恢复整队 paused_capacity 并完成解析与索引。
      teamACapacityFull = false;
      await reconcileDatasetTrainingDocuments();

      await vi.waitFor(
        async () => {
          for (const collectionId of [a1.data.collectionId, a2.data.collectionId]) {
            expect(await teamA.detail(collectionId)).toMatchObject({
              code: 200,
              data: {
                activeTrainingAmount: 0,
                finalErrorAmount: 0,
                slowestTrainingStatus: CollectionTrainingStatusEnum.ready
              }
            });
            expect(
              (await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId }))
                ?.training
            ).toBeUndefined();
          }
        },
        { timeout: 10_000 }
      );
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      limitSpy?.mockRestore();
      read.mockRestore();
      performance.documentMaxProcess = previousConcurrency;
      await redis.close();
    }
  },
  20_000
);

it.skipIf(!redisUrl)(
  'pauses all active collections of a team before reading sources when AI points are exhausted',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentMaxProcess;
    performance.documentMaxProcess = 1;
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockResolvedValue({ title: 'Team B document', rawText: 'Searchable text for team B.' });
    let limitSpy: MockInstance<typeof teamLimit.checkDatasetIndexLimit> | undefined;

    try {
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();

      const teamA = await createParseContext();
      const teamB = await createParseContext();
      const [a1, a2, b1] = await Promise.all([
        teamA.createLink('https://example.com/team-a-unpaid-1'),
        teamA.createLink('https://example.com/team-a-unpaid-2'),
        teamB.createLink('https://example.com/team-b-paid')
      ]);
      expect(a1.code).toBe(200);
      expect(a2.code).toBe(200);
      expect(b1.code).toBe(200);

      const [indexOnlyCollection] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(teamA.root.teamId),
            tmbId: String(teamA.root.tmbId),
            datasetId: String(teamA.dataset._id),
            name: 'Team A index collection',
            nameSortKey: buildDatasetCollectionNameSortKey('Team A index collection'),
            type: DatasetCollectionTypeEnum.virtual
          }
        ]
      });
      expect(
        await Call(pushHandler, {
          auth: teamA.root,
          body: {
            collectionId: String(indexOnlyCollection._id),
            trainingType: DatasetCollectionDataProcessModeEnum.chunk,
            data: [{ q: 'Pending index chunk for unpaid team' }]
          }
        })
      ).toMatchObject({ code: 200, data: { insertLen: 1 } });

      limitSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockImplementation(async ({ teamId }) => {
          if (teamId === teamA.root.teamId) {
            return Promise.reject(TeamErrEnum.aiPointsNotEnough);
          }
          return { totalPoints: null, usedPoints: null };
        });

      await initDatasetTrainingWorker();
      await queue.resume();

      await vi.waitFor(
        async () => {
          for (const collectionId of [a1.data.collectionId, a2.data.collectionId]) {
            const doc = await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId });
            expect(doc?.training).toMatchObject({
              status: 'paused_unpaid',
              parse: { status: 'active' }
            });
            expect(doc?.training?.pausedAt).toBeInstanceOf(Date);
            expect(doc?.training).not.toHaveProperty('runId');
          }
          const indexDoc = await injectRepo(DatasetCollectionRepoToken).findById({
            id: indexOnlyCollection._id
          });
          expect(indexDoc?.training).toMatchObject({ status: 'paused_unpaid' });
          expect(indexDoc?.training).not.toHaveProperty('runId');

          expect(await teamB.detail(b1.data.collectionId)).toMatchObject({
            code: 200,
            data: {
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
        },
        { timeout: 10_000 }
      );

      expect(
        limitSpy.mock.calls.filter(([args]) => args.teamId === teamA.root.teamId)
      ).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ teamId: teamB.root.teamId }));
    } finally {
      limitSpy?.mockRestore();
      read.mockRestore();
      performance.documentMaxProcess = previousConcurrency;
      await redis.close();
    }
  },
  15_000
);

it.skipIf(!redisUrl)(
  'fails only the oversized collection when post-chunk capacity check fails',
  async () => {
    const redis = await openTrainingQueue(redisUrl);
    const performance = getSystemInstanceConfig().performance.dataset;
    const previousConcurrency = performance.documentMaxProcess;
    performance.documentMaxProcess = 1;
    const largeLink = 'https://example.com/large-doc';
    const smallLink = 'https://example.com/small-doc';
    const largeText = Array.from(
      { length: 5 },
      (_, index) =>
        `Section ${index + 1}: ` +
        'Oversized document sentence for deterministic chunk splitting verification. '.repeat(30)
    ).join('\n\n');
    const smallText = 'Small document text that fits within remaining dataset capacity.';
    const read = vi
      .spyOn(datasetRead, 'readDatasetSourceRawText')
      .mockImplementation(async ({ sourceId }) => ({
        rawText: sourceId === largeLink ? largeText : smallText
      }));
    let limitSpy: MockInstance<typeof teamLimit.checkDatasetIndexLimit> | undefined;

    try {
      const queue = datasetTrainingMQService.getQueue();
      await queue.pause();

      const team = await createParseContext();
      const large = await team.createLink(largeLink);
      const small = await team.createLink(smallLink);
      expect(large.code).toBe(200);
      expect(small.code).toBe(200);

      // 入口 insertLen=1 放行，仅分块后实际估算超出剩余容量时拒绝，模拟仍有少量余量的场景。
      limitSpy = vi
        .spyOn(teamLimit, 'checkDatasetIndexLimit')
        .mockImplementation(async ({ insertLen = 0 }) => {
          if (insertLen > 1) return Promise.reject(TeamErrEnum.datasetSizeNotEnough);
          return { totalPoints: null, usedPoints: null };
        });

      await initDatasetTrainingWorker();
      await queue.resume();

      await vi.waitFor(
        async () => {
          expect(
            await injectRepo(DatasetCollectionRepoToken).findById({ id: large.data.collectionId })
          ).toMatchObject({
            training: {
              status: 'active',
              parse: { status: 'error', errorMsg: getErrText(TeamErrEnum.datasetSizeNotEnough) }
            }
          });
          expect(await team.detail(small.data.collectionId)).toMatchObject({
            code: 200,
            data: {
              activeTrainingAmount: 0,
              finalErrorAmount: 0,
              slowestTrainingStatus: CollectionTrainingStatusEnum.ready
            }
          });
          expect(
            (await injectRepo(DatasetCollectionRepoToken).findById({ id: small.data.collectionId }))
              ?.training
          ).toBeUndefined();
        },
        { timeout: 10_000 }
      );

      expect(await countDatasetDataDocs({ collectionId: large.data.collectionId })).toBe(0);
      expect(await findDatasetDataDocs({ collectionId: small.data.collectionId })).toEqual([
        expect.objectContaining({ q: smallText })
      ]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      limitSpy?.mockRestore();
      read.mockRestore();
      performance.documentMaxProcess = previousConcurrency;
      await redis.close();
    }
  },
  15_000
);

it('commits media parse chunks and usage atomically, writes cache after commit, and skips both on lost ownership or tx rollback', async () => {
  const root = await getRootUser();
  const models = getModelTestDefaults();
  if (!models.embedding?.modelId || !models.llm?.modelId) {
    throw new Error('Expected default test models');
  }
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Media Parse Commit Boundary',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: models.embedding.modelId,
      agentModelId: models.llm.modelId,
      videoModelId: models.llm.modelId
    }
  });
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);

  let capturedProcessor: ((job: { data: { collectionId: string } }) => Promise<void>) | undefined;
  const isPausedMock = vi.fn().mockResolvedValue(false);
  const fakeQueue: ReturnType<typeof datasetTrainingMQService.getQueue> = Object.assign(
    Object.create(null),
    { setGlobalConcurrency: vi.fn().mockResolvedValue(undefined), isPaused: isPausedMock }
  );
  const fakeWorker: ReturnType<typeof datasetTrainingMQService.getWorker> = Object.assign(
    Object.create(null),
    { off: vi.fn().mockReturnThis(), on: vi.fn().mockReturnThis() }
  );
  const writeCacheSpy = vi
    .spyOn(datasetMediaParse, 'writeDatasetMediaParseCache')
    .mockResolvedValue(undefined);
  const pushUsageSpy = vi
    .spyOn(usageController, 'pushLLMTrainingUsage')
    .mockResolvedValue({ totalPoints: 0 });
  const prepareSpy = vi.spyOn(datasetParseQueue, 'prepareDatasetCollectionParse');
  const spies = [
    vi.spyOn(datasetTrainingMQService, 'getQueue').mockReturnValue(fakeQueue),
    vi.spyOn(datasetTrainingMQService, 'getWorker').mockImplementation((processor) => {
      capturedProcessor = (job) =>
        Promise.resolve(Reflect.apply(processor, undefined, [job])).then(() => undefined);
      return fakeWorker;
    }),
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined),
    vi
      .spyOn(teamLimit, 'checkDatasetIndexLimit')
      .mockResolvedValue({ totalPoints: null, usedPoints: null }),
    writeCacheSpy,
    pushUsageSpy,
    prepareSpy
  ];

  const sampleMeta = {
    startSeconds: 0,
    endSeconds: 15,
    title: '开场'
  };
  const setupCase = async (name: string) => {
    const usageId = String(new Types.ObjectId());
    const fileId = `dataset/${String(dataset._id)}/${name}`;
    const [col] = await collectionRepo.createMany({
      items: [
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          type: DatasetCollectionTypeEnum.video,
          fileId,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          training: { status: 'active', usageId, revision: 1, parse: { status: 'active' } }
        }
      ]
    });
    const mediaParseCache: datasetMediaParse.MediaParseCacheEntry = {
      sourceId: `media:video:${models.llm!.modelId}:${fileId}`,
      sourceName: name,
      text: JSON.stringify({ segments: [{ ...sampleMeta, transcript: '测试视频片段正文' }] }),
      fileId,
      modelId: models.llm!.modelId
    };
    return {
      collectionId: String(col._id),
      usageId,
      prepared: {
        trainingMode: TrainingModeEnum.index,
        existingCollectionVectorCount: 0,
        streamCsvRawText: undefined,
        trainingData: [
          {
            q: '[00:00 - 00:15] 开场\n测试视频片段正文',
            a: '',
            chunkIndex: 0,
            metadata: sampleMeta
          }
        ],
        embeddingModelData: models.embedding!,
        agentModelData: models.llm!,
        vlmModelData: undefined,
        vlmModelConfigured: false,
        collectionUpdate: { name: undefined, rawTextLength: 20, hashRawText: 'hash-1' },
        paragraphUsage: undefined,
        mediaParseUsage: {
          teamId: String(root.teamId),
          usageId,
          model: models.llm!,
          inputTokens: 120,
          outputTokens: 60,
          type: UsageItemTypeEnum.training_videoParse as const
        },
        mediaParseCache
      }
    };
  };

  try {
    await initDatasetTrainingWorker();
    expect(capturedProcessor).toBeDefined();

    // 1) 成功提交：暂存与计费同事务提交，提交后才写解析缓存并转正时间轴元数据。
    const callOrder: string[] = [];
    const ok = await setupCase('ok.mp4');
    prepareSpy.mockResolvedValueOnce(ok.prepared);
    pushUsageSpy.mockImplementationOnce(async (_params, opts) => {
      callOrder.push(opts?.tx ? 'usage-in-tx' : 'usage-no-tx');
      const colDoc = await getDatasetCollectionsRaw().findOne({
        _id: new Types.ObjectId(ok.collectionId)
      });
      expect(colDoc?.training?.parse?.parseRunId).toBeUndefined();
      expect(await countDatasetDataDocs({ collectionId: ok.collectionId })).toBe(0);
      return { totalPoints: 0 };
    });
    writeCacheSpy.mockImplementationOnce(async () => {
      callOrder.push('write-cache');
      const colDoc = await getDatasetCollectionsRaw().findOne({
        _id: new Types.ObjectId(ok.collectionId)
      });
      expect(colDoc?.training?.parse?.parseRunId).toBeTruthy();
      expect(colDoc?.training?.parse?.stagedCount).toBe(1);
    });
    isPausedMock
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await capturedProcessor!({ data: { collectionId: ok.collectionId } });
    expect(callOrder).toEqual(['usage-in-tx', 'write-cache']);
    expect(pushUsageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ usageId: ok.usageId, type: UsageItemTypeEnum.training_videoParse }),
      expect.objectContaining({ tx: expect.anything(), event: expect.anything() })
    );
    expect(writeCacheSpy).toHaveBeenCalledExactlyOnceWith(ok.prepared.mediaParseCache);
    expect(await countDatasetDataDocs({ collectionId: ok.collectionId })).toBe(1);
    expect((await findOneDatasetDataDoc({ collectionId: ok.collectionId }))?.metadata).toEqual(
      sampleMeta
    );

    // 2) 失去任务所有权：解析耗时期间 runId 被抢占，无分块、无计费、无缓存。
    pushUsageSpy.mockClear();
    writeCacheSpy.mockClear();
    isPausedMock.mockResolvedValue(false);
    const lost = await setupCase('lost.mp4');
    prepareSpy.mockImplementationOnce(async () => {
      await getDatasetCollectionsRaw().updateOne(
        { _id: new Types.ObjectId(lost.collectionId) },
        { $set: { 'training.runId': 'another-worker-run' } }
      );
      return lost.prepared;
    });
    await capturedProcessor!({ data: { collectionId: lost.collectionId } });
    expect(await countDatasetDataDocs({ collectionId: lost.collectionId })).toBe(0);
    expect(pushUsageSpy).not.toHaveBeenCalled();
    expect(writeCacheSpy).not.toHaveBeenCalled();

    // 3) 事务内失败回滚：计费抛错时分块回滚，且不写缓存。
    pushUsageSpy.mockClear();
    writeCacheSpy.mockClear();
    const rollback = await setupCase('rollback.mp4');
    prepareSpy.mockResolvedValueOnce(rollback.prepared);
    pushUsageSpy.mockRejectedValueOnce(new Error('usage tx failed'));
    await expect(
      capturedProcessor!({ data: { collectionId: rollback.collectionId } })
    ).rejects.toThrow('usage tx failed');
    expect(await countDatasetDataDocs({ collectionId: rollback.collectionId })).toBe(0);
    expect(writeCacheSpy).not.toHaveBeenCalled();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
});

it('skips retries with info log on external empty link while preserving retries and error log on local EMFILE', async () => {
  const root = await getRootUser();
  const models = getModelTestDefaults();
  if (!models.embedding?.modelId || !models.llm?.modelId) {
    throw new Error('Expected default test models');
  }
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Link Parse Error Classification Boundary',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: models.embedding.modelId,
      agentModelId: models.llm.modelId
    }
  });
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const createLinkCollection = async (name: string, rawLink: string) => {
    const [col] = await collectionRepo.createMany({
      items: [
        {
          teamId: String(root.teamId),
          tmbId: String(root.tmbId),
          datasetId: String(dataset._id),
          name,
          nameSortKey: buildDatasetCollectionNameSortKey(name),
          type: DatasetCollectionTypeEnum.link,
          rawLink,
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          training: {
            status: 'active',
            usageId: String(new Types.ObjectId()),
            revision: 1,
            parse: { status: 'active' }
          }
        }
      ]
    });
    return col;
  };

  const emptyCol = await createLinkCollection('empty-link', 'https://example.com/empty-shell');
  const emfileCol = await createLinkCollection('emfile-link', 'https://example.com/emfile-failure');

  const getWorkerSpy = vi.spyOn(datasetTrainingMQService, 'getWorker');
  const axiosGetSpy = vi.spyOn(axios, 'get');
  const logger = getLogger();
  const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const spies = [
    getWorkerSpy,
    axiosGetSpy,
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false),
    vi.spyOn(stringUtils, 'htmlToMarkdown').mockResolvedValue(''),
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined),
    vi
      .spyOn(teamLimit, 'checkDatasetIndexLimit')
      .mockResolvedValue({ totalPoints: null, usedPoints: null }),
    infoSpy,
    errorSpy
  ];

  try {
    await initDatasetTrainingWorker();
    const registeredProcessor = getWorkerSpy.mock.calls.at(-1)?.[0];
    expect(registeredProcessor).toBeDefined();
    const invokeProcessor = (job: Pick<Job<DatasetTrainingJobData>, 'data'>) =>
      Promise.resolve(Reflect.apply(registeredProcessor!, undefined, [job])).then(() => undefined);

    // 1. 外部目标返回空壳 HTML（或 404）：只抓取 1 次，记 info，不记 error。
    axiosGetSpy.mockResolvedValue({
      status: 200,
      data: '<html><body><script>boot()</script><style>.x{}</style></body></html>'
    });
    await invokeProcessor({ data: { collectionId: String(emptyCol._id) } });

    expect(axiosGetSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      'Document training item failed',
      expect.objectContaining({
        collectionId: String(emptyCol._id),
        stage: TrainingModeEnum.parse
      })
    );
    expect(errorSpy).not.toHaveBeenCalledWith('Document training item failed', expect.anything());
    expect(await collectionRepo.findById({ id: String(emptyCol._id) })).toMatchObject({
      training: {
        parse: {
          status: 'error',
          errorMsg: 'Can not fetch content from link'
        }
      }
    });

    // 2. 本机 EMFILE（含 cause 包装）：按系统故障保留 3 次抓取重试并记录 error 告警。
    axiosGetSpy.mockClear();
    infoSpy.mockClear();
    errorSpy.mockClear();
    const emfileError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    });
    axiosGetSpy.mockRejectedValue(emfileError);

    await invokeProcessor({ data: { collectionId: String(emfileCol._id) } });

    expect(axiosGetSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledWith(
      'Document training item failed',
      expect.objectContaining({
        collectionId: String(emfileCol._id),
        stage: TrainingModeEnum.parse
      })
    );
    expect(infoSpy).not.toHaveBeenCalledWith('Document training item failed', expect.anything());
    expect(await collectionRepo.findById({ id: String(emfileCol._id) })).toMatchObject({
      training: {
        parse: {
          status: 'error'
        }
      }
    });
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
});
