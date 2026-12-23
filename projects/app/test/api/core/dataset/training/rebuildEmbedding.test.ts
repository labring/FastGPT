import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import textHandler from '@/pages/api/core/dataset/collection/create/text';
import retrainHandler from '@/pages/api/core/dataset/collection/create/reTrainingCollection';
import retryHandler from '@/pages/api/core/dataset/training/updateTrainingData';
import cancelHandler from '@/pages/api/core/dataset/training/deleteTrainingData';
import { cancelDocumentTrainingTask } from '@/service/core/dataset/training/documentActions';
import statusHandler from '@/pages/api/core/dataset/training/getDatasetTrainingQueue';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  registerRebuild,
  runRebuild,
  recoverDatasetRebuilds
} from '@fastgpt/service/core/dataset/training/rebuild';
import {
  claimDatasetTrainingRun,
  isPreparingDocument
} from '@fastgpt/service/core/dataset/training/mongo/progress';
import {
  datasetEmbeddingRebuildInProgress,
  lockDatasetForIndexWrite
} from '@fastgpt/service/core/dataset/training/orchestration';
import { getDatasetRawCollection } from '@test/utils/datasetModelIssueFixture';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import handler from '@/pages/api/core/dataset/training/rebuildEmbedding';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import type {
  EmbeddingModelDataType,
  LLMModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import * as modelCatalogService from '@fastgpt/service/core/ai/model/catalog/service';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  clearDatasetDataCollection,
  findDatasetDataDocById,
  insertDatasetDataDoc,
  insertDatasetDataDocs,
  countDatasetDataDocs
} from '@test/utils/datasetDataFixture';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createTrainingUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { countLegacyDatasetTrainingDocs } from '@test/utils/legacyDatasetTrainingFixture';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getRootUser } from '@test/datas/users';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
vi.unmock('@fastgpt/service/core/ai/model/catalog/service');
vi.unmock('@fastgpt/service/support/user/audit/util');
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.mock('@fastgpt/dal/redis/bullmq/services/datasetTraining', () => ({
  datasetTrainingMQService: {
    enqueue: vi.fn().mockResolvedValue({ id: 'document-job' }),
    enqueueBatch: vi.fn().mockResolvedValue([])
  }
}));

let testRoot: Awaited<ReturnType<typeof getRootUser>>;
let visionEmbeddingModel: EmbeddingModelDataType;
let textOnlyEmbeddingModel: EmbeddingModelDataType;
let datasetVlmModel: LLMModelDataType;
let agentModel: LLMModelDataType;

const createDatasetContext = async ({
  currentVectorModel = textOnlyEmbeddingModel,
  vlmModel
}: {
  currentVectorModel?: EmbeddingModelDataType;
  vlmModel?: LLMModelDataType;
} = {}) => {
  const root = testRoot;
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'test dataset',
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      vectorModelId: currentVectorModel.modelId,
      agentModelId: agentModel.modelId,
      ...(vlmModel && { vlmModelId: vlmModel.modelId })
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'test collection',
        nameSortKey: buildDatasetCollectionNameSortKey('test collection'),
        type: DatasetCollectionTypeEnum.file,
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        datasetId: String(dataset._id),
        imageIndex: true
      }
    ]
  });

  return { root, dataset, collection };
};

describe('POST /api/core/dataset/training/rebuildEmbedding', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    testRoot = await getRootUser();
    getSystemInstanceConfig().performance.dataset.documentMaxProcess = 1;
    const { llm, embedding: defaultEmbeddingModel } = getModelTestDefaults();
    if (!llm || !defaultEmbeddingModel) throw new Error('Default test models are not initialized');
    agentModel = llm;
    visionEmbeddingModel = {
      ...defaultEmbeddingModel,
      modelId: '507f1f77bcf86cd799439012',
      model: 'vision-embedding',
      name: 'vision-embedding',
      config: {
        ...defaultEmbeddingModel.config,
        vision: true
      }
    };
    textOnlyEmbeddingModel = {
      ...defaultEmbeddingModel,
      modelId: '507f1f77bcf86cd799439013',
      model: 'text-only-embedding',
      name: 'text-only-embedding',
      config: {
        ...defaultEmbeddingModel.config,
        vision: false
      }
    };
    datasetVlmModel = {
      ...agentModel,
      modelId: '507f1f77bcf86cd799439014',
      model: 'dataset-vlm-model',
      name: 'dataset-vlm-model',
      config: {
        ...agentModel.config,
        vision: true
      }
    };

    [visionEmbeddingModel, textOnlyEmbeddingModel, datasetVlmModel].forEach((model) => {
      addModelTestModel(model);
    });
  });

  it('should keep image index and enqueue only rebuild mode when the new embedding model supports images', async () => {
    const { root, dataset, collection } = await createDatasetContext();
    await getDatasetRawCollection().updateOne(
      { _id: new Types.ObjectId(dataset._id) },
      {
        $set: {
          modelIssues: [
            {
              modelId: textOnlyEmbeddingModel.modelId,
              slot: 'embedding',
              status: 'upcoming_deprecation'
            }
          ]
        }
      }
    );
    const data = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'question with ![cat](dataset/team/cat.png)',
      indexes: [
        {
          type: DatasetDataIndexTypeEnum.custom,
          text: 'manual index',
          dataId: 'manual_id'
        }
      ]
    });

    expect(
      (await modelCatalogService.getSystemModelHandle()).getModelData(
        { modelId: visionEmbeddingModel.modelId },
        { type: 'embedding' }
      )
    ).toEqual(visionEmbeddingModel);
    expect(
      (await modelCatalogService.getSystemModelHandle()).getModelData(
        { modelId: agentModel.modelId },
        { type: 'llm' }
      )
    ).toEqual(agentModel);

    const getTeamModelHandleSpy = vi.spyOn(modelCatalogService, 'getTeamModelHandle');
    onTestFinished(() => getTeamModelHandleSpy.mockRestore());
    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: visionEmbeddingModel.modelId
      }
    });

    const updatedDataset = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    const updatedCollection = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id
    });
    const pending = await findDatasetDataDocById(data._id);

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    // 目录只在鉴权时读取一次，审计必须复用快照，不能额外发起主库版本查询。
    expect(getTeamModelHandleSpy).toHaveBeenCalledTimes(1);
    expect(String(updatedDataset?.vectorModelId)).toBe(visionEmbeddingModel.modelId);
    expect(updatedDataset).not.toHaveProperty('modelIssues');
    expect(updatedCollection?.imageIndex).toBe(true);
    expect(updatedCollection?.training).toMatchObject({
      status: 'active',
      usageId: expect.any(String)
    });
    expect(pending).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending,
      indexes: [
        { type: DatasetDataIndexTypeEnum.custom, text: 'manual index', dataId: 'manual_id' }
      ]
    });
    expect(await countLegacyDatasetTrainingDocs({ datasetId: dataset._id })).toBe(0);

    // 审计在重建任务落库后异步写入：正文用模型展示名，内部 ID 单独保留以便排查改名。
    await vi.waitFor(
      async () => {
        const logs = await findTeamAuditDocs({
          teamId: root.teamId,
          event: 'dataset.index.rebuild'
        });
        expect(logs).toHaveLength(1);
        expect(logs[0].metadata).toEqual(
          expect.objectContaining({
            datasetName: 'test dataset',
            oldModelName: textOnlyEmbeddingModel.name,
            newModelName: visionEmbeddingModel.name,
            oldModelId: textOnlyEmbeddingModel.modelId,
            newModelId: visionEmbeddingModel.modelId
          })
        );
      },
      { timeout: 5000 }
    );
  });

  it('should disable image index and enqueue rebuild mode when the new embedding model has no image capability', async () => {
    const { root, dataset, collection } = await createDatasetContext({
      currentVectorModel: visionEmbeddingModel
    });
    const data = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'question with ![cat](dataset/team/cat.png)'
    });

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: textOnlyEmbeddingModel.modelId
      }
    });

    const updatedDataset = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    const updatedCollection = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id
    });

    expect(res.code).toBe(200);
    expect(String(updatedDataset?.vectorModelId)).toBe(textOnlyEmbeddingModel.modelId);
    expect(updatedDataset?.chunkSettings?.imageIndex).toBe(false);
    expect(updatedCollection?.imageIndex).toBe(false);
    expect(await findDatasetDataDocById(data._id)).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    expect(await countLegacyDatasetTrainingDocs({ datasetId: dataset._id })).toBe(0);
  });

  it('should enqueue only rebuild mode for image data when VLM is configured', async () => {
    const { root, dataset, collection } = await createDatasetContext({
      currentVectorModel: visionEmbeddingModel,
      vlmModel: datasetVlmModel
    });
    const data = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: '',
      imageId: 'dataset/team/main.png'
    });

    expect(
      (await modelCatalogService.getSystemModelHandle()).getModelData(
        { modelId: datasetVlmModel.modelId },
        { type: 'llm', vision: true }
      )
    ).toEqual(datasetVlmModel);

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: textOnlyEmbeddingModel.modelId
      }
    });

    expect(res.code).toBe(200);
    expect(await findDatasetDataDocById(data._id)).toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    expect(await countLegacyDatasetTrainingDocs({ datasetId: dataset._id })).toBe(0);
  });

  it('should reject model rebuilding while the shared rebuild queue is busy', async () => {
    const { root, dataset, collection } = await createDatasetContext();
    await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'pending',
      indexes: [],
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: visionEmbeddingModel.modelId
      }
    });

    expect(res.code).toBe(500);
    await expect(injectRepo(DatasetRepoToken).findById({ id: dataset._id })).resolves.toMatchObject(
      {
        vectorModelId: textOnlyEmbeddingModel.modelId
      }
    );
    await expect(countLegacyDatasetTrainingDocs({ datasetId: dataset._id })).resolves.toBe(0);
  });

  it('keeps the committed model switch and rebuild markers when Redis publication fails', async () => {
    const { root, dataset, collection } = await createDatasetContext();
    const data = await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'original',
      indexes: []
    });
    const publish = vi.mocked(datasetTrainingMQService.enqueueBatch);
    publish.mockRejectedValueOnce(new Error('Redis publication failed'));

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: visionEmbeddingModel.modelId
      }
    });
    expect(res.code).toBe(200);
    expect(publish).toHaveBeenCalledWith([String(collection._id)]);
    await expect(injectRepo(DatasetRepoToken).findById({ id: dataset._id })).resolves.toMatchObject(
      {
        vectorModelId: visionEmbeddingModel.modelId
      }
    );
    await expect(findDatasetDataDocById(data._id)).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: collection._id })
    ).resolves.toMatchObject({
      training: { status: 'active', usageId: expect.any(String) }
    });
    await expect(countLegacyDatasetTrainingDocs({ datasetId: dataset._id })).resolves.toBe(0);
  });

  it('should reject rebuilding with an unauthorized team vector model', async () => {
    const { root, dataset } = await createDatasetContext();
    const unauthorizedTeamEmbedding: EmbeddingModelDataType = {
      ...visionEmbeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'unauthorized-embedding',
      name: 'unauthorized-embedding',
      scope: ModelScopeEnum.team,
      teamId: '507f1f77bcf86cd799439088',
      tmbId: '507f1f77bcf86cd799439077'
    };
    addModelTestModel(unauthorizedTeamEmbedding);

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: unauthorizedTeamEmbedding.modelId
      }
    });

    expect(res.error).toBeDefined();
    expect(res.code).toBe(500);
  });

  it('starts a new billing round with the new vector model when the previous round is not yet closed', async () => {
    const { root, dataset, collection } = await createDatasetContext();
    const { usageId: previousUsageId } = await createTrainingUsage({
      datasetId: String(dataset._id),
      teamId: root.teamId,
      tmbId: root.tmbId,
      appName: collection.name,
      billSource: UsageSourceEnum.training,
      trainingCollectionId: String(collection._id),
      vectorModelId: textOnlyEmbeddingModel.modelId
    });
    await connectionMongo.connection.db!.collection('dataset_collections').updateOne(
      { _id: new Types.ObjectId(collection._id) },
      {
        $set: {
          training: {
            status: 'active',
            revision: 3,
            usageId: previousUsageId,
            runId: 'previous-run'
          }
        }
      }
    );
    await insertDatasetDataDoc({
      teamId: root.teamId,
      tmbId: root.tmbId,
      datasetId: dataset._id,
      collectionId: collection._id,
      q: 'already indexed chunk',
      indexes: []
    });

    const res = await Call(handler, {
      auth: root,
      body: {
        datasetId: String(dataset._id),
        vectorModelId: visionEmbeddingModel.modelId
      }
    });

    expect(res.code).toBe(200);
    const updatedCollection = await injectRepo(DatasetCollectionRepoToken).findById({
      id: collection._id
    });
    expect(updatedCollection?.training).toEqual({
      status: 'active',
      revision: 4,
      usageId: expect.any(String)
    });
    const nextUsageId = updatedCollection?.training?.usageId;
    expect(nextUsageId).not.toBe(previousUsageId);

    const usageItemRepo = injectRepo(UsageItemRepoToken);
    const items = await usageItemRepo.listByUsageIds({
      teamId: root.teamId,
      usageIds: [previousUsageId, nextUsageId!]
    });
    const oldVectorItem = items.find(
      (item) =>
        item.usageId === previousUsageId && item.itemType === UsageItemTypeEnum.training_vector
    );
    const newVectorItem = items.find(
      (item) => item.usageId === nextUsageId && item.itemType === UsageItemTypeEnum.training_vector
    );
    expect(String(oldVectorItem?.modelId)).toBe(textOnlyEmbeddingModel.modelId);
    expect(String(newVectorItem?.modelId)).toBe(visionEmbeddingModel.modelId);
  });

  it('跨批时按篇开放训练，断点与标记一起提交，接管不重复建账', async () => {
    const { root, dataset, collection: first } = await createDatasetContext();
    const scope = { teamId: String(root.teamId), datasetId: dataset._id };
    const tmbId = String(root.tmbId);
    const docs = injectRepo(DatasetCollectionRepoToken);
    const [large, last] = await docs.createMany({
      items: ['B', 'C'].map((name) => ({
        ...scope,
        tmbId,
        name,
        nameSortKey: name,
        type: DatasetCollectionTypeEnum.file
      }))
    });
    const { usageId } = await createTrainingUsage({
      datasetId: String(dataset._id),
      teamId: root.teamId,
      tmbId,
      appName: large.name,
      billSource: UsageSourceEnum.training,
      trainingCollectionId: large._id,
      vectorModelId: textOnlyEmbeddingModel.modelId
    });
    await connectionMongo.connection
      .db!.collection('dataset_collections')
      .updateOne(
        { _id: new Types.ObjectId(large._id) },
        { $set: { training: { status: 'active', revision: 3, usageId, runId: 'old-run' } } }
      );
    const chunks = await insertDatasetDataDocs(
      [first, large, last].flatMap((doc, i) =>
        Array.from({ length: [999, 1002, 1][i] }, () => ({
          ...scope,
          tmbId,
          collectionId: doc._id,
          q: 'chunk',
          indexes: []
        }))
      )
    );
    const repo = injectRepo(DatasetRepoToken);
    const target = {
      kind: 'embedding' as const,
      tmbId,
      vectorModelId: textOnlyEmbeddingModel.modelId!,
      disableImageIndex: false
    };
    const register = () =>
      runInTransaction((tx) => registerRebuild({ scope, target, tx }), {
        repos: [DatasetRepoToken]
      });
    const task = await register();
    await expect(register()).rejects.toThrow('already in progress');
    // 仅登记了任务，尚无待训练分块时也应沿用换模的业务提示。
    const switchAgain = await Call(handler, {
      auth: root,
      body: { datasetId: dataset._id, vectorModelId: visionEmbeddingModel.modelId }
    });
    expect(switchAgain.error).toBe(datasetEmbeddingRebuildInProgress);
    const pending = () =>
      countDatasetDataDocs({
        ...scope,
        indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
      });
    const publish = vi.mocked(datasetTrainingMQService.enqueueBatch);
    let page = 0;
    await expect(
      runRebuild({
        scope,
        task,
        assertValid: () => {
          if (++page === 2) throw new Error('interrupt');
        }
      })
    ).rejects.toThrow('interrupt');
    const saved = await repo.findRebuildTask(scope);
    expect(saved).toMatchObject({
      step: 1,
      collectionId: large._id,
      dataId: String(chunks[999]._id),
      affectedDataCount: 1000
    });
    expect(await pending()).toBe(1000);
    expect(publish.mock.calls).toEqual([[[first._id]]]);
    // 固定在第一批提交之后。最后一篇尚未标记，不能按空闲文档创建、重训或重试。
    vi.mocked(getS3DatasetSource).mockClear();
    const [create, retrain, retry, retryAll] = await Promise.all([
      Call(textHandler, {
        auth: root,
        body: { datasetId: dataset._id, name: 'test', text: 'new' }
      }),
      Call(retrainHandler, { auth: root, body: { collectionId: last._id } }),
      Call(retryHandler, { auth: root, body: { dataId: String(chunks.at(-1)!._id) } }),
      Call(retryHandler, { auth: root, body: { datasetId: dataset._id } })
    ]);
    for (const response of [create, retrain, retry, retryAll]) {
      expect(response.error).toMatchObject({
        statusCode: 409,
        message: 'Dataset index rebuild in progress'
      });
    }
    expect(getS3DatasetSource).not.toHaveBeenCalled();
    expect((await docs.findById({ id: last._id }))?.training).toBeUndefined();
    const firstUsage = (await docs.findById({ id: first._id }))?.training?.usageId;
    expect(firstUsage).toBeTruthy();
    expect((await docs.findById({ id: large._id }))?.training).toEqual({
      status: 'active',
      revision: 3,
      usageId
    });
    expect(await docs.lockTrainingRun({ collectionId: large._id, runId: 'old-run' })).toBe(false);
    const status = await Call(statusHandler, { auth: root, query: { datasetId: dataset._id } });
    expect(status.data.rebuild).toEqual({ affectedDataCount: 1000, updatedAt: expect.anything() });
    expect(await isPreparingDocument({ ...scope, collectionId: large._id.toUpperCase() })).toBe(
      true
    );
    expect(await claimDatasetTrainingRun({ collectionId: large._id, runId: 'stale' })).toBeNull();
    expect(
      await claimDatasetTrainingRun({ collectionId: large._id.toUpperCase(), runId: 'uppercase' })
    ).toBeNull();
    expect(await claimDatasetTrainingRun({ collectionId: first._id, runId: 'first' })).toBeTruthy();
    await expect(
      runInTransaction((tx) => lockDatasetForIndexWrite(scope, tx), { repos: [DatasetRepoToken] })
    ).rejects.toThrow('rebuild in progress');
    await recoverDatasetRebuilds(() => {});
    expect(await pending()).toBe(1000);
    await expect(runRebuild({ scope, task })).rejects.toThrow('progress changed');
    expect(await pending()).toBe(1000);
    await getDatasetRawCollection().updateOne(
      { _id: new Types.ObjectId(dataset._id) },
      {
        $set: {
          vectorModelId: target.vectorModelId.toUpperCase(),
          'rebuildTask.updatedAt': new Date(Date.now() - 11 * 60 * 1000)
        }
      }
    );
    await recoverDatasetRebuilds(() => {});
    await recoverDatasetRebuilds(() => {});
    expect(await repo.findRebuildTask(scope)).toBeUndefined();
    expect(await pending()).toBe(2002);
    await expect(
      runInTransaction(
        (tx) =>
          lockDatasetForIndexWrite({ ...scope, vectorModelId: visionEmbeddingModel.modelId }, tx),
        { repos: [DatasetRepoToken] }
      )
    ).rejects.toThrow('configuration changed');
    await runInTransaction(
      (tx) =>
        lockDatasetForIndexWrite({ ...scope, vectorModelId: textOnlyEmbeddingModel.modelId }, tx),
      { repos: [DatasetRepoToken] }
    );
    expect(publish.mock.calls).toEqual([[[first._id]], [[large._id, last._id]]]);
    expect((await docs.findById({ id: first._id }))?.training?.usageId).toBe(firstUsage);
    const resumed = (await docs.findById({ id: large._id }))?.training;
    expect(resumed?.revision).toBe(4);
    expect(resumed?.usageId).not.toBe(usageId);
    expect(await claimDatasetTrainingRun({ collectionId: large._id, runId: 'new' })).toBeTruthy();
  });

  it.each([
    { size: 1000, remove: '文档' },
    { size: 1001, remove: '文档' },
    { size: 1001, remove: '尾块' }
  ])(
    '首篇 $size 个分块，第一批后移除$remove，仅给就绪的活跃文档建账和投递',
    async ({ size, remove }) => {
      const { root, dataset, collection } = await createDatasetContext();
      const scope = { teamId: String(root.teamId), datasetId: dataset._id };
      const tmbId = String(root.tmbId);
      const docs = injectRepo(DatasetCollectionRepoToken);
      const [next] = await docs.createMany({
        items: [
          {
            ...scope,
            tmbId,
            name: 'next',
            nameSortKey: 'next',
            type: DatasetCollectionTypeEnum.file
          }
        ]
      });
      const keepDocument = remove === '尾块';
      const oldUsageId = new Types.ObjectId().toHexString();
      const collections = connectionMongo.connection.db!.collection('dataset_collections');
      const filter = { _id: new Types.ObjectId(collection._id) };
      if (keepDocument) {
        await collections.updateOne(filter, {
          $set: { training: { status: 'active', revision: 1, usageId: oldUsageId } }
        });
      }
      const chunks = await insertDatasetDataDocs(
        Array.from({ length: size + 1 }, (_, i) => ({
          ...scope,
          tmbId,
          collectionId: i === size ? next._id : collection._id,
          ...(keepDocument &&
            i === size - 1 && { indexStatus: DatasetDataIndexStatusEnum.rebuildIndexFailed }),
          q: 'chunk',
          indexes: []
        }))
      );
      const task = await runInTransaction(
        (tx) =>
          registerRebuild({
            scope,
            tx,
            target: {
              kind: 'embedding',
              tmbId,
              vectorModelId: textOnlyEmbeddingModel.modelId!,
              disableImageIndex: false
            }
          }),
        { repos: [DatasetRepoToken] }
      );
      let page = 0;
      await expect(
        runRebuild({
          scope,
          task,
          assertValid: () => {
            if (++page === 2) throw new Error('stop');
          }
        })
      ).rejects.toThrow('stop');
      const saved = await injectRepo(DatasetRepoToken).findRebuildTask(scope);
      expect(saved?.collectionId).toBe(collection._id);
      if (size === 1000) expect(saved).not.toHaveProperty('dataId');
      else expect(saved?.dataId).toBeTruthy();
      const publish = vi.mocked(datasetTrainingMQService.enqueueBatch);
      expect(publish.mock.calls).toEqual(size === 1000 ? [[[collection._id]]] : []);
      publish.mockClear();
      if (!keepDocument) {
        await collections.updateOne(filter, { $set: { deleteTime: new Date() } });
      } else {
        const taskId = String(chunks[size - 1]._id);
        const collectionId = collection._id;
        await expect(
          cancelDocumentTrainingTask({ scope: { ...scope, collectionId }, taskId })
        ).rejects.toMatchObject({ statusCode: 409 });
        const cancel = await Call(cancelHandler, {
          auth: root,
          body: { collectionId, dataId: taskId }
        });
        expect(cancel.error).toMatchObject({ statusCode: 409 });
        expect(await findDatasetDataDocById(taskId)).toBeTruthy();
        // 模拟升级前留下的断点，尾块已被旧实例删除，前 1000 块仍要按新模型建账。
        expect((await clearDatasetDataCollection({ _id: chunks[size - 1]._id })).deletedCount).toBe(
          1
        );
      }
      expect(await runRebuild({ scope, task: saved! })).toBe(1001);
      const ready = keepDocument ? [collection._id, next._id] : [next._id];
      expect(publish.mock.calls).toEqual([[ready]]);
      if (keepDocument) {
        const training = (await docs.findById({ id: collection._id }))?.training;
        expect(training?.revision).toBe(2);
        expect(training?.usageId).toBeTruthy();
        expect(training?.usageId).not.toBe(oldUsageId);
      }
      expect(
        await countDatasetDataDocs({
          ...scope,
          collectionId: collection._id,
          indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
        })
      ).toBe(1000);
      expect(await injectRepo(DatasetRepoToken).findRebuildTask(scope)).toBeUndefined();
    }
  );
});
