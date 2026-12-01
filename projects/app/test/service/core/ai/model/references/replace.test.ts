import { replaceTeamModelReferences } from '@/service/core/ai/model/references/replace';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { RerankModelDataSchema, TTSModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { Types } from '@fastgpt/service/common/mongo';
import * as modelCatalog from '@fastgpt/service/core/ai/model/catalog/service';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import * as modelService from '@fastgpt/service/core/ai/model/service';
import { MongoAIModel } from '@fastgpt/service/core/ai/model/schema';
import * as appResourceService from '@fastgpt/service/core/app/resource/service';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { MongoDatasetData } from '@fastgpt/service/core/dataset/data/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoTeamAudit } from '@fastgpt/service/support/user/audit/schema';
import { getRootUser } from '@test/datas/users';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.unmock('@fastgpt/service/support/user/audit/util');
vi.mock('@fastgpt/dal/redis/bullmq/services/datasetTraining', () => ({
  datasetTrainingMQService: {
    enqueue: vi.fn().mockResolvedValue({ id: 'rebuild' }),
    enqueueBatch: vi.fn().mockResolvedValue([])
  }
}));

type Actor = Pick<Awaited<ReturnType<typeof getRootUser>>, 'teamId' | 'tmbId' | 'isRoot'>;
let actor: Actor;

beforeEach(async () => {
  vi.clearAllMocks();
  const { teamId, tmbId, isRoot } = await getRootUser();
  actor = { teamId, tmbId, isRoot };
});
afterEach(() => vi.restoreAllMocks());

const modelFields = (name: string) => ({
  modelId: String(new Types.ObjectId()),
  model: name,
  name
});
const createModels = () => {
  const { llm, embedding } = getModelTestDefaults();
  if (!llm || !embedding) throw new Error('Expected the default model fixtures');
  const tts = TTSModelDataSchema.parse({
    ...llm,
    type: ModelTypeEnum.tts,
    config: { voices: [{ label: 'Voice', value: 'old-voice' }] }
  });
  const rerank = RerankModelDataSchema.parse({
    ...llm,
    type: ModelTypeEnum.rerank,
    config: { maxToken: 512 }
  });
  const models = {
    disabledLlm: { ...llm, ...modelFields('disabled-llm'), isActive: false },
    activeLlm: {
      ...llm,
      ...modelFields('active-llm'),
      isActive: true,
      config: { ...llm.config, vision: true }
    },
    textLlm: {
      ...llm,
      ...modelFields('text-llm'),
      isActive: true,
      config: { ...llm.config, vision: false }
    },
    upcomingLlm: {
      ...llm,
      ...modelFields('upcoming-llm'),
      isActive: true,
      isUpcomingDeprecation: true
    },
    disabledTts: { ...tts, ...modelFields('disabled-tts'), isActive: false },
    activeTts: {
      ...tts,
      ...modelFields('active-tts'),
      isActive: true,
      config: {
        ...tts.config,
        voices: [
          { label: 'Empty', value: ' ' },
          { label: 'Voice', value: 'new-voice' }
        ]
      }
    },
    disabledEmbedding: { ...embedding, ...modelFields('disabled-embedding'), isActive: false },
    activeEmbedding: {
      ...embedding,
      ...modelFields('active-embedding'),
      isActive: true,
      config: { ...embedding.config, vision: false }
    },
    activeRerank: { ...rerank, ...modelFields('active-rerank'), isActive: true }
  };
  Object.values(models).forEach(addModelTestModel);
  const invalidTargets = {
    llmModelId: models.activeLlm.modelId,
    embeddingModelId: models.activeEmbedding.modelId,
    ttsModelId: models.activeTts.modelId,
    rerankModelId: models.activeRerank.modelId
  };
  return { ...models, invalidTargets };
};

const chatNode = (nodeId: string, value: unknown): StoreNodeItemType => ({
  nodeId,
  name: nodeId,
  flowNodeType: FlowNodeTypeEnum.chatNode,
  inputs: [
    {
      key: NodeInputKeyEnum.aiModelId,
      label: 'Model',
      value,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
    }
  ],
  outputs: []
});

const createAppVersion = (
  appId: string,
  nodes: StoreNodeItemType[],
  modelIds: string[],
  options?: { isPublish?: boolean; chatConfig?: AppChatConfigType; name?: string }
) =>
  MongoAppVersion.create({
    appId,
    tmbId: actor.tmbId,
    versionName: options?.name ?? '原有版本',
    isPublish: options?.isPublish ?? true,
    nodes,
    edges: [],
    chatConfig: options?.chatConfig,
    resources: modelIds.map((id) => ({ type: 'model', id }))
  });

const createPublishedApp = async (
  {
    nodes,
    modelIds,
    chatConfig
  }: { nodes: StoreNodeItemType[]; modelIds: string[]; chatConfig?: AppChatConfigType },
  teamId = actor.teamId
) => {
  const app = await MongoApp.create({
    teamId,
    tmbId: actor.tmbId,
    type: AppTypeEnum.workflow,
    name: '客服应用'
  });
  const appId = String(app._id);
  const published = await createAppVersion(appId, nodes, modelIds, { chatConfig });
  await MongoApp.updateOne({ _id: appId }, { $set: { publishedVersionId: published._id } });
  return { appId, published };
};

const readPublished = async (appId: string) => {
  const app = await MongoApp.findById(appId).lean();
  if (!app?.publishedVersionId) throw new Error('Expected a published version');
  const version = await MongoAppVersion.findById(app.publishedVersionId).lean();
  if (!version) throw new Error('Expected the published version document');
  return { app, version };
};

describe('replace team model references', () => {
  it('publishes one new version for invalid references and preserves old versions and other teams', async () => {
    const { activeLlm, activeTts, disabledLlm, disabledTts, upcomingLlm, invalidTargets } =
      createModels();
    const nodes = [
      chatNode('disabled', disabledLlm.modelId),
      chatNode('removed', 'removed-llm'),
      chatNode('upcoming', upcomingLlm.modelId),
      chatNode('dynamic', '{{modelId}}'),
      chatNode('variable', ['upstream', 'modelId'])
    ];
    const chatConfig: AppChatConfigType = {
      ttsConfig: { type: 'model', modelId: disabledTts.modelId, voice: 'old' }
    };
    const modelIds = [disabledLlm.modelId, 'removed-llm', upcomingLlm.modelId, disabledTts.modelId];
    const { appId, published } = await createPublishedApp({ nodes, modelIds, chatConfig });
    const draft = await createAppVersion(appId, nodes, modelIds, { isPublish: false });
    const external = await createPublishedApp(
      { nodes, modelIds, chatConfig },
      String(new Types.ObjectId())
    );
    const unrelated = await createPublishedApp({
      nodes: [chatNode('keep', activeLlm.modelId)],
      modelIds: [activeLlm.modelId]
    });
    const findVersion = vi.spyOn(MongoAppVersion, 'findOne');

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: invalidTargets
      })
    ).resolves.toEqual({ completed: true });

    const saved = await readPublished(appId);
    expect(String(saved.version._id)).not.toBe(String(published._id));
    expect(saved.version).toMatchObject({
      isPublish: true,
      tmbId: actor.tmbId,
      versionName: expect.stringMatching(/^模型替换 - \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
      edges: [],
      chatConfig: { ttsConfig: { modelId: activeTts.modelId, voice: 'new-voice' } }
    });
    expect(String(saved.app.pluginData?.nodeVersion)).toBe(String(saved.version._id));
    expect(saved.version.nodes.map((node) => node.inputs[0].value)).toEqual([
      activeLlm.modelId,
      activeLlm.modelId,
      upcomingLlm.modelId,
      '{{modelId}}',
      ['upstream', 'modelId']
    ]);
    expect(saved.version.resources).toHaveLength(3);
    expect(saved.version.resources).toEqual(
      expect.arrayContaining(
        [activeLlm.modelId, activeTts.modelId, upcomingLlm.modelId].map((id) => ({
          type: 'model',
          id
        }))
      )
    );
    const readWorkflows = findVersion.mock.calls.filter(
      ([, projection]) =>
        typeof projection === 'object' && projection !== null && 'nodes' in projection
    );
    expect(readWorkflows).toHaveLength(1);
    expect(String(readWorkflows[0][0]?._id)).toBe(String(published._id));
    await expect(MongoAppVersion.countDocuments({ appId })).resolves.toBe(3);
    const originals = await MongoAppVersion.find({
      _id: { $in: [published._id, draft._id] }
    }).lean();
    expect(originals.map((row) => row.nodes[0].inputs[0].value)).toEqual([
      disabledLlm.modelId,
      disabledLlm.modelId
    ]);
    expect(String((await readPublished(external.appId)).version._id)).toBe(
      String(external.published._id)
    );
    expect(String((await readPublished(unrelated.appId)).version._id)).toBe(
      String(unrelated.published._id)
    );

    await replaceTeamModelReferences(actor, {
      mode: 'invalid',
      replacements: invalidTargets
    });
    await expect(MongoAppVersion.countDocuments({ appId })).resolves.toBe(3);
  });

  it('applies specific mappings to original slot values and publishes once for multiple matches', async () => {
    const { activeLlm, textLlm, upcomingLlm } = createModels();
    const { appId } = await createPublishedApp({
      nodes: [chatNode('A', activeLlm.modelId), chatNode('B', textLlm.modelId)],
      modelIds: [activeLlm.modelId, textLlm.modelId]
    });
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: activeLlm.modelId, targetModelId: textLlm.modelId },
          { sourceModelId: textLlm.modelId, targetModelId: upcomingLlm.modelId }
        ]
      })
    ).resolves.toEqual({ completed: true });
    expect((await readPublished(appId)).version.nodes.map((node) => node.inputs[0].value)).toEqual([
      textLlm.modelId,
      upcomingLlm.modelId
    ]);
    await expect(MongoAppVersion.countDocuments({ appId })).resolves.toBe(2);
  });

  it('retries against the version published concurrently and aborts an insert on a failed pointer update', async () => {
    const { disabledLlm, activeLlm, invalidTargets } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('original', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });
    const concurrent = await createAppVersion(
      appId,
      [chatNode('concurrent', disabledLlm.modelId)],
      [disabledLlm.modelId]
    );
    const originalResolver = appResourceService.resolveSelectedToolModelKeysResolver;
    vi.spyOn(appResourceService, 'resolveSelectedToolModelKeysResolver').mockImplementationOnce(
      async (input) => {
        await MongoApp.collection.updateOne(
          { _id: new Types.ObjectId(appId) },
          { $set: { publishedVersionId: concurrent._id } }
        );
        return originalResolver(input);
      }
    );
    const update = MongoApp.updateOne.bind(MongoApp);
    const updateOne = vi
      .spyOn(MongoApp, 'updateOne')
      .mockImplementationOnce((filter, patch, options) =>
        update({ ...filter, publishedVersionId: published._id }, patch, options)
      );
    const result = await replaceTeamModelReferences(actor, {
      mode: 'invalid',
      replacements: invalidTargets
    });
    expect(result).toEqual({ completed: true });
    expect(updateOne).toHaveBeenCalledTimes(2);
    expect((await readPublished(appId)).version.nodes).toMatchObject([
      { nodeId: 'concurrent', inputs: [{ value: activeLlm.modelId }] }
    ]);
    // 原版本、并发发布版本及成功提交的替换版本。失败的 CAS 插入已回滚。
    await expect(MongoAppVersion.countDocuments({ appId })).resolves.toBe(3);
  });

  it('reports an exhausted app CAS conflict and leaves sources enabled', async () => {
    const { activeLlm, textLlm } = createModels();
    const teamModel = {
      ...activeLlm,
      ...modelFields('team-source'),
      scope: ModelScopeEnum.team,
      teamId: actor.teamId,
      tmbId: actor.tmbId
    };
    await MongoAIModel.create({ ...teamModel, _id: teamModel.modelId });
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('source', teamModel.modelId)],
      modelIds: [teamModel.modelId]
    });
    const update = MongoApp.updateOne.bind(MongoApp);
    const conflict = vi
      .spyOn(MongoApp, 'updateOne')
      .mockImplementation((filter, patch, options) =>
        update({ ...filter, publishedVersionId: new Types.ObjectId() }, patch, options)
      );
    const disable = vi.spyOn(modelService, 'updateModelStatus').mockResolvedValue(undefined);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: teamModel.modelId, targetModelId: textLlm.modelId }],
        disableSourceModels: true
      })
    ).resolves.toEqual({ completed: false, error: 'Some model references could not be replaced' });
    expect(conflict).toHaveBeenCalledTimes(4);
    expect(disable).not.toHaveBeenCalled();
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    await expect(MongoAppVersion.countDocuments({ appId })).resolves.toBe(1);
  });

  it('updates dataset language slots before rebuild and skips a dataset that is still training', async () => {
    const { disabledLlm, disabledEmbedding, activeLlm, activeEmbedding, invalidTargets } =
      createModels();
    const createDataset = async (name: string, isTraining = false) => {
      const dataset = await MongoDataset.create({
        ...actor,
        name,
        agentModelId: disabledLlm.modelId,
        vlmModelId: disabledLlm.modelId,
        vectorModelId: disabledEmbedding.modelId,
        chunkSettings: { imageIndex: true }
      });
      const collection = await MongoDatasetCollection.create({
        ...actor,
        datasetId: dataset._id,
        name,
        imageIndex: true,
        type: DatasetCollectionTypeEnum.file
      });
      const data = await MongoDatasetData.create({
        ...actor,
        datasetId: dataset._id,
        collectionId: collection._id,
        q: name,
        ...(isTraining && { indexStatus: DatasetDataIndexStageEnum.index })
      });
      return { dataset, collection, data };
    };
    const ready = await createDataset('完成索引');
    const busy = await createDataset('正在训练', true);

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: invalidTargets
      })
    ).resolves.toEqual({ completed: false, error: 'Some model references could not be replaced' });
    await expect(MongoDataset.findById(ready.dataset._id).lean()).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vlmModelId: activeLlm.modelId,
      vectorModelId: activeEmbedding.modelId,
      chunkSettings: { imageIndex: true }
    });
    await expect(
      MongoDatasetCollection.findById(ready.collection._id).lean()
    ).resolves.toMatchObject({
      imageIndex: true,
      training: { status: 'active', usageId: expect.any(String) }
    });
    await expect(MongoDatasetData.findById(ready.data._id).lean()).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    await expect(MongoDataset.findById(busy.dataset._id).lean()).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vlmModelId: activeLlm.modelId,
      vectorModelId: disabledEmbedding.modelId
    });
    await expect(MongoDatasetData.findById(busy.data._id).lean()).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.index
    });
    expect(datasetTrainingMQService.enqueueBatch).toHaveBeenCalledWith([
      String(ready.collection._id)
    ]);
    await vi.waitFor(async () => {
      const audit = await MongoTeamAudit.findOne({
        teamId: actor.teamId,
        event: 'dataset.index.rebuild'
      }).lean();
      expect(audit?.metadata).toMatchObject({
        datasetName: '完成索引',
        oldModelId: disabledEmbedding.modelId,
        newModelId: activeEmbedding.modelId
      });
    });
  });

  it('preflights a non-vision target only for matching image slots and compares legacy BSON values', async () => {
    const { disabledLlm, activeLlm, textLlm, invalidTargets } = createModels();
    const dataset = await MongoDataset.collection.insertOne({
      teamId: new Types.ObjectId(actor.teamId),
      tmbId: new Types.ObjectId(actor.tmbId),
      name: '视觉知识库',
      agentModel: disabledLlm.model,
      vlmModelId: new Types.ObjectId(disabledLlm.modelId)
    });
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('original', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });
    for (const body of [
      { mode: 'invalid', replacements: { ...invalidTargets, llmModelId: textLlm.modelId } },
      {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: textLlm.modelId }]
      }
    ] as const) {
      // 类型工厂生成独立可变输入，和 HTTP 解析后的对象保持一致。
      await expect(
        replaceTeamModelReferences(
          actor,
          body.mode === 'invalid' ? body : { mode: body.mode, replacements: [...body.replacements] }
        )
      ).rejects.toThrow('must support vision');
    }
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    expect(
      (await MongoDataset.collection.findOne({ _id: dataset.insertedId }))?.agentModelId
    ).toBeUndefined();

    await MongoDataset.collection.updateOne(
      { _id: dataset.insertedId },
      { $set: { vlmModelId: activeLlm.modelId } }
    );
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: textLlm.modelId }]
      })
    ).resolves.toEqual({ completed: true });
    await expect(MongoDataset.findById(dataset.insertedId).lean()).resolves.toMatchObject({
      agentModelId: textLlm.modelId,
      vlmModelId: activeLlm.modelId
    });
  });

  it('skips application scans for an embedding-only mapping and switches an empty dataset', async () => {
    const { disabledEmbedding, activeEmbedding } = createModels();
    const dataset = await MongoDataset.create({
      ...actor,
      name: '空知识库',
      vectorModel: disabledEmbedding.model,
      chunkSettings: { imageIndex: true }
    });
    const appFind = vi.spyOn(MongoApp, 'find');
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: disabledEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({ completed: true });
    expect(appFind).not.toHaveBeenCalled();
    await expect(MongoDataset.findById(dataset._id).lean()).resolves.toMatchObject({
      vectorModelId: activeEmbedding.modelId,
      chunkSettings: { imageIndex: false }
    });
    expect(datasetTrainingMQService.enqueueBatch).not.toHaveBeenCalled();
  });

  it('disables only active source models owned by the current team after success', async () => {
    const { activeLlm, textLlm } = createModels();
    const teamModel = {
      ...activeLlm,
      ...modelFields('team-source'),
      scope: ModelScopeEnum.team,
      teamId: actor.teamId,
      tmbId: String(new Types.ObjectId())
    };
    const inactiveTeamModel = {
      ...teamModel,
      ...modelFields('inactive-team-source'),
      isActive: false
    };
    await MongoAIModel.create(
      [teamModel, inactiveTeamModel].map((model) => ({ ...model, _id: model.modelId }))
    );
    const disable = vi.spyOn(modelService, 'updateModelStatus');
    const result = await replaceTeamModelReferences(actor, {
      mode: 'specific',
      replacements: [teamModel, inactiveTeamModel, activeLlm].map(({ modelId }) => ({
        sourceModelId: modelId,
        targetModelId: textLlm.modelId
      })),
      disableSourceModels: true
    });
    expect(result).toEqual({ completed: true });
    expect(disable).toHaveBeenCalledExactlyOnceWith({
      allTeamMembers: true,
      teamId: actor.teamId,
      modelIds: [teamModel.modelId],
      isActive: false
    });
    await expect(MongoAIModel.findById(teamModel.modelId).lean()).resolves.toMatchObject({
      isActive: false
    });
  });

  it('rejects missing sources, mismatched target types, inactive targets and TTS without a voice before writes', async () => {
    const { activeLlm, disabledLlm, activeTts, activeRerank, invalidTargets } = createModels();
    const noVoice = { ...activeTts, ...modelFields('no-voice'), config: { voices: [] } };
    addModelTestModel(noVoice);
    const scan = vi.spyOn(MongoApp, 'find');
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: 'deleted', targetModelId: activeLlm.modelId }]
      })
    ).rejects.toHaveProperty('message', ModelErrEnum.unExist);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: activeLlm.modelId, targetModelId: activeRerank.modelId }]
      })
    ).rejects.toHaveProperty('displayMessage', `Model type mismatch: ${activeRerank.name}`);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: { ...invalidTargets, llmModelId: disabledLlm.modelId }
      })
    ).rejects.toHaveProperty('displayMessage', `Model is disabled: ${disabledLlm.name}`);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: { ...invalidTargets, ttsModelId: noVoice.modelId }
      })
    ).rejects.toThrow('available voice');
    expect(scan).not.toHaveBeenCalled();
  });

  it('requires realtime use permission for the target even for a team owner or root', async () => {
    const { activeLlm, disabledLlm } = createModels();
    const privateTarget = {
      ...activeLlm,
      ...modelFields('private-target'),
      scope: ModelScopeEnum.team,
      teamId: actor.teamId,
      tmbId: String(new Types.ObjectId())
    };
    await MongoAIModel.create({ ...privateTarget, _id: privateTarget.modelId });
    const scan = vi.spyOn(MongoApp, 'find');
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: privateTarget.modelId }]
      })
    ).rejects.toHaveProperty('message', ModelErrEnum.unAuthModel);
    expect(scan).not.toHaveBeenCalled();
  });

  it('stops before writing when the catalogue version changes during replacement', async () => {
    const { disabledLlm, invalidTargets } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('original', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });
    const initial = await modelCatalog.getTeamModelHandle({ teamId: actor.teamId });
    const changed = createModelHandle({
      models: [...initial.getAllModels()],
      configuredDefaultModelIds: {},
      revision: initial.revision + 1,
      version: 'new-catalog-version'
    });
    vi.spyOn(modelCatalog, 'getTeamModelHandle')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(changed);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: invalidTargets
      })
    ).resolves.toEqual({ completed: false, error: 'Replacement conditions changed' });
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
  });
});
