import {
  getTeamModelImpactSummary,
  hasTeamModelImpact
} from '@/service/core/ai/model/references/impact';
import { replaceTeamModelReferences } from '@/service/core/ai/model/references/replace';
import * as rebuildDatasetEmbeddingModule from '@/service/core/dataset/training/rebuildDatasetEmbedding';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  RerankModelDataSchema,
  STTModelDataSchema,
  TTSModelDataSchema
} from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { SystemToolDetailSchema } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import type { AppChatConfigType, AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import type { ReplaceModelReferencesBody } from '@fastgpt/global/openapi/core/ai/model/references';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as modelCatalog from '@fastgpt/service/core/ai/model/catalog/service';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import * as modelService from '@fastgpt/service/core/ai/model/service';
import { createAIModel, findAIModelDocById } from '@test/utils/aiModelFixture';
import * as appResourceService from '@fastgpt/service/core/app/resource/service';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  createPublishedAppVersionIfCurrent,
  PublishedAppVersionConflictError,
  updatePublishedAppVersionResourcesIfCurrent
} from '@fastgpt/service/core/app/entity';
import { getAppVersionById } from '@fastgpt/service/core/app/version/controller';
import {
  createWorkflowResourceContext,
  filterWorkflowToolList,
  hasWorkflowResource
} from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  APP_COLLECTION_NAME,
  findAppById,
  getAppCollection,
  insertAppDoc,
  updateOneAppDoc
} from '@test/utils/appFixture';
import {
  countAppVersionDocs,
  createAppVersionDoc,
  findAppVersionDocs,
  findOneAppVersionDoc,
  getAppVersionCollection,
  updateOneAppVersionDoc
} from '@test/utils/appVersionFixture';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as datasetEntity from '@fastgpt/service/core/dataset/entity';
import { findDatasetDataDocById, insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import * as modelAuth from '@fastgpt/service/support/permission/model/auth';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { findOneTeamAuditDoc, findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getRootUser, getUser } from '@test/datas/users';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appRepoOverrides = vi.hoisted((): Partial<AppRepository> => ({}));
const appVersionRepoOverrides = vi.hoisted((): Partial<AppVersionRepository> => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withAppVersion = createDalRepoContainerMock({
    actual,
    tokenName: 'AppVersionRepository',
    overrides: appVersionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withAppVersion,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
});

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
afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  resetDalRepoOverrides(appVersionRepoOverrides);
  vi.restoreAllMocks();
});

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
  createAppVersionDoc({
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
  const app = await insertAppDoc({
    teamId,
    tmbId: actor.tmbId,
    type: AppTypeEnum.workflow,
    name: '客服应用'
  });
  const appId = String(app._id);
  const published = await createAppVersion(appId, nodes, modelIds, { chatConfig });
  await updateOneAppDoc({
    filter: { _id: appId },
    update: { $set: { publishedVersionId: published._id } }
  });
  return { appId, published };
};

const readPublished = async (appId: string) => {
  const app = await findAppById(appId);
  if (!app?.publishedVersionId) throw new Error('Expected a published version');
  const version = await findOneAppVersionDoc({ _id: app.publishedVersionId });
  if (!version) throw new Error('Expected the published version document');
  return { app, version };
};

const datasetRepo = injectRepo(DatasetRepoToken);
const getDatasetsCollection = () => connectionMongo.connection.collection('datasets');

describe('replace team model references', () => {
  it('publishes one new version for invalid references and preserves old versions and other teams', async () => {
    const { activeLlm, activeTts, disabledLlm, upcomingLlm, invalidTargets } = createModels();
    const nodes = [
      chatNode('disabled', disabledLlm.modelId),
      chatNode('removed', 'removed-llm'),
      chatNode('upcoming', upcomingLlm.modelId),
      chatNode('dynamic', '{{modelId}}'),
      chatNode('variable', ['upstream', 'modelId'])
    ];
    const chatConfig: AppChatConfigType = {
      ttsConfig: { type: 'model', modelId: 'removed-tts', voice: 'old' }
    };
    const modelIds = [disabledLlm.modelId, 'removed-llm', upcomingLlm.modelId, 'removed-tts'];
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
    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindWorkflow = appVersionRepo.findWorkflowByIdAndAppId.bind(appVersionRepo);
    const findWorkflowSpy = vi.fn(
      (...args: Parameters<AppVersionRepository['findWorkflowByIdAndAppId']>) =>
        realFindWorkflow(...args)
    );
    appVersionRepoOverrides.findWorkflowByIdAndAppId = findWorkflowSpy;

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
      versionName: i18nT('config_model:replace_modal_title'),
      edges: [],
      chatConfig: { ttsConfig: { modelId: activeTts.modelId, voice: 'new-voice' } }
    });
    expect(String(saved.app.pluginData?.nodeVersion)).toBe(String(saved.version._id));
    expect(saved.version.nodes.map((node) => node.inputs[0].value)).toEqual([
      disabledLlm.modelId,
      activeLlm.modelId,
      upcomingLlm.modelId,
      '{{modelId}}',
      ['upstream', 'modelId']
    ]);
    expect(saved.version.resources).toHaveLength(4);
    expect(saved.version.resources).toEqual(
      expect.arrayContaining(
        [disabledLlm.modelId, activeLlm.modelId, activeTts.modelId, upcomingLlm.modelId].map(
          (id) => ({
            type: 'model',
            id
          })
        )
      )
    );
    expect(findWorkflowSpy).toHaveBeenCalledTimes(1);
    expect(findWorkflowSpy.mock.calls[0][0].id).toBe(String(published._id));
    await expect(countAppVersionDocs({ appId })).resolves.toBe(3);
    const originals = await findAppVersionDocs({
      _id: { $in: [published._id, draft._id] }
    });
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
    await expect(countAppVersionDocs({ appId })).resolves.toBe(3);
  });

  it('publishes once when multiple source models share a target and leaves a repeat unchanged', async () => {
    const { activeLlm, textLlm, upcomingLlm } = createModels();
    const { appId } = await createPublishedApp({
      nodes: [chatNode('A', activeLlm.modelId), chatNode('B', textLlm.modelId)],
      modelIds: [activeLlm.modelId, textLlm.modelId]
    });
    const body = {
      mode: 'specific',
      replacements: [
        { sourceModelId: activeLlm.modelId, targetModelId: upcomingLlm.modelId },
        { sourceModelId: textLlm.modelId, targetModelId: upcomingLlm.modelId }
      ]
    } satisfies ReplaceModelReferencesBody;
    await expect(replaceTeamModelReferences(actor, body)).resolves.toEqual({ completed: true });
    expect((await readPublished(appId)).version.nodes.map((node) => node.inputs[0].value)).toEqual([
      upcomingLlm.modelId,
      upcomingLlm.modelId
    ]);
    await expect(replaceTeamModelReferences(actor, body)).resolves.toEqual({ completed: true });
    await expect(countAppVersionDocs({ appId })).resolves.toBe(2);
  });

  it('rejects a deprecated target only in upcoming mode', async () => {
    const { upcomingLlm, activeLlm } = createModels();
    const upcomingTarget = {
      ...upcomingLlm,
      ...modelFields('other-upcoming-llm')
    };
    addModelTestModel(upcomingTarget);
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('original', upcomingLlm.modelId)],
      modelIds: [upcomingLlm.modelId]
    });
    const replacements = [
      { sourceModelId: upcomingLlm.modelId, targetModelId: upcomingTarget.modelId }
    ];

    await expect(
      replaceTeamModelReferences(actor, { mode: 'upcoming', replacements })
    ).rejects.toThrow(i18nT('config_model:replace_target_upcoming'));
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));

    await expect(
      replaceTeamModelReferences(actor, { mode: 'specific', replacements })
    ).resolves.toEqual({ completed: true });
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'upcoming',
        replacements: [{ sourceModelId: upcomingTarget.modelId, targetModelId: activeLlm.modelId }]
      })
    ).resolves.toEqual({ completed: true });
    expect((await readPublished(appId)).version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
  });

  it('rejects a re-enabled source from the disabled tab before writing', async () => {
    const { activeLlm, textLlm } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('original', activeLlm.modelId)],
      modelIds: [activeLlm.modelId]
    });
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'disabled',
        replacements: [{ sourceModelId: activeLlm.modelId, targetModelId: textLlm.modelId }]
      })
    ).rejects.toThrow(i18nT('config_model:replace_conditions_changed'));
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
  });

  it('leaves an invalid index untouched unless an embedding target is supplied', async () => {
    const { activeLlm, activeEmbedding, invalidTargets } = createModels();
    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '失效索引知识库',
        agentModelId: 'removed-llm',
        vectorModelId: 'removed-embedding'
      }
    });
    const { embeddingModelId: _embeddingModelId, ...replacements } = invalidTargets;
    const body: ReplaceModelReferencesBody = {
      mode: 'invalid',
      replacements
    };

    await expect(replaceTeamModelReferences(actor, body)).resolves.toEqual({ completed: true });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vectorModelId: 'removed-embedding'
    });
    expect(datasetTrainingMQService.enqueue).not.toHaveBeenCalled();

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'invalid',
        replacements: invalidTargets
      })
    ).resolves.toEqual({ completed: true });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vectorModelId: activeEmbedding.modelId
    });
  });

  it('retries against the version published concurrently and aborts an insert on a failed pointer update', async () => {
    const { disabledLlm, activeLlm } = createModels();
    const { appId } = await createPublishedApp({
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
        await updateOneAppDoc({
          filter: { _id: appId },
          update: { $set: { publishedVersionId: concurrent._id } }
        });
        return originalResolver(input);
      }
    );
    const appRepo = injectRepo(AppRepoToken);
    const realCasUpdatePointer = appRepo.casUpdatePublishedVersionPointer.bind(appRepo);
    const updateOne = vi
      .fn<AppRepository['casUpdatePublishedVersionPointer']>()
      .mockResolvedValueOnce(false)
      .mockImplementation((params) => realCasUpdatePointer(params));
    appRepoOverrides.casUpdatePublishedVersionPointer = updateOne;
    const result = await replaceTeamModelReferences(actor, {
      mode: 'specific',
      replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
    });
    expect(result).toEqual({ completed: true });
    expect(updateOne).toHaveBeenCalledTimes(2);
    expect((await readPublished(appId)).version.nodes).toMatchObject([
      { nodeId: 'concurrent', inputs: [{ value: activeLlm.modelId }] }
    ]);
    // 原版本、并发发布版本及成功提交的替换版本。失败的 CAS 插入已回滚。
    await expect(countAppVersionDocs({ appId })).resolves.toBe(3);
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
    await createAIModel({ ...teamModel, _id: teamModel.modelId });
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('source', teamModel.modelId)],
      modelIds: [teamModel.modelId]
    });
    const conflict = vi
      .fn<AppRepository['casUpdatePublishedVersionPointer']>()
      .mockResolvedValue(false);
    appRepoOverrides.casUpdatePublishedVersionPointer = conflict;
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: teamModel.modelId, targetModelId: textLlm.modelId }]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_references_failed')
    });
    expect(conflict).toHaveBeenCalledTimes(4);
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    await expect(countAppVersionDocs({ appId })).resolves.toBe(1);
  });

  it('updates dataset language slots before rebuild and skips a dataset that is still training', async () => {
    const { disabledLlm, disabledEmbedding, activeLlm, activeEmbedding } = createModels();
    const createDataset = async (name: string, isTraining = false) => {
      const dataset = await datasetRepo.create({
        data: {
          teamId: actor.teamId,
          tmbId: actor.tmbId,
          name,
          agentModelId: disabledLlm.modelId,
          vlmModelId: disabledLlm.modelId,
          vectorModelId: disabledEmbedding.modelId,
          chunkSettings: { imageIndex: true }
        }
      });
      const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(actor.teamId),
            tmbId: String(actor.tmbId),
            datasetId: String(dataset._id),
            name,
            nameSortKey: buildDatasetCollectionNameSortKey(name),
            imageIndex: true,
            type: DatasetCollectionTypeEnum.file
          }
        ]
      });
      const data = await insertDatasetDataDoc({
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
        mode: 'specific',
        replacements: [
          { sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId },
          { sourceModelId: disabledEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_references_failed')
    });
    await expect(datasetRepo.findById({ id: ready.dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vlmModelId: activeLlm.modelId,
      vectorModelId: activeEmbedding.modelId,
      chunkSettings: { imageIndex: true }
    });
    await expect(
      injectRepo(DatasetCollectionRepoToken).findById({ id: ready.collection._id })
    ).resolves.toMatchObject({
      imageIndex: true,
      training: { status: 'active', usageId: expect.any(String) }
    });
    await expect(findDatasetDataDocById(ready.data._id)).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.rebuildIndexPending
    });
    await expect(datasetRepo.findById({ id: busy.dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vlmModelId: activeLlm.modelId,
      vectorModelId: disabledEmbedding.modelId
    });
    await expect(findDatasetDataDocById(busy.data._id)).resolves.toMatchObject({
      indexStatus: DatasetDataIndexStageEnum.index
    });
    expect(datasetTrainingMQService.enqueueBatch).toHaveBeenCalledWith([
      String(ready.collection._id)
    ]);
    await vi.waitFor(async () => {
      const audit = await findOneTeamAuditDoc({
        teamId: actor.teamId,
        event: 'dataset.index.rebuild'
      });
      expect(audit?.metadata).toMatchObject({
        datasetName: '完成索引',
        oldModelId: disabledEmbedding.modelId,
        newModelId: activeEmbedding.modelId
      });
    });
  });

  it('preflights matching image model IDs, updates historical BSON IDs and ignores names', async () => {
    const { disabledLlm, activeLlm, textLlm } = createModels();
    const datasetsCollection = getDatasetsCollection();
    const dataset = await datasetsCollection.insertOne({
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
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: textLlm.modelId }]
      })
    ).rejects.toThrow(i18nT('config_model:replace_target_requires_vision'));
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    expect(
      (await datasetsCollection.findOne({ _id: dataset.insertedId }))?.agentModelId
    ).toBeUndefined();

    await datasetsCollection.updateOne(
      { _id: dataset.insertedId },
      { $set: { vlmModelId: activeLlm.modelId } }
    );
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: textLlm.modelId }]
      })
    ).resolves.toEqual({ completed: true });
    await expect(datasetsCollection.findOne({ _id: dataset.insertedId })).resolves.toMatchObject({
      agentModel: disabledLlm.model,
      vlmModelId: activeLlm.modelId
    });
    expect(
      (await datasetsCollection.findOne({ _id: dataset.insertedId }))?.agentModelId
    ).toBeUndefined();

    await datasetsCollection.updateOne(
      { _id: dataset.insertedId },
      { $set: { vlmModelId: new Types.ObjectId(disabledLlm.modelId) } }
    );
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
      })
    ).resolves.toEqual({ completed: true });
    await expect(datasetsCollection.findOne({ _id: dataset.insertedId })).resolves.toMatchObject({
      agentModel: disabledLlm.model,
      vlmModelId: activeLlm.modelId
    });
  });

  it('returns the same vision validation key if an image reference appears after preflight', async () => {
    const { disabledLlm, textLlm } = createModels();
    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '并发修改图片理解模型',
        agentModelId: disabledLlm.modelId
      }
    });
    const iterateRows = datasetEntity.iterateDatasetModelReplacementRows;
    vi.spyOn(datasetEntity, 'iterateDatasetModelReplacementRows').mockImplementationOnce(
      async function* (teamId) {
        await getDatasetsCollection().updateOne(
          { _id: new Types.ObjectId(dataset._id) },
          { $set: { vlmModelId: disabledLlm.modelId } }
        );
        yield* iterateRows(teamId);
      }
    );

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: textLlm.modelId }]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_target_requires_vision')
    });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      agentModelId: disabledLlm.modelId,
      vlmModelId: disabledLlm.modelId
    });
  });

  it('skips application scans for an embedding-only mapping and switches an empty dataset', async () => {
    const { disabledEmbedding, activeEmbedding } = createModels();
    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '空知识库',
        vectorModelId: disabledEmbedding.modelId,
        vectorModel: disabledEmbedding.model,
        vlmModel: 'legacy-vision-model',
        chunkSettings: { imageIndex: true }
      }
    });
    const nameOnly = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '仅有历史索引名称',
        vectorModel: disabledEmbedding.model
      }
    });
    const appScan = vi.fn();
    appRepoOverrides.findTeamPublishedAppPointerPage = appScan;
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: disabledEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({ completed: true });
    expect(appScan).not.toHaveBeenCalled();
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      vectorModelId: activeEmbedding.modelId,
      vectorModel: disabledEmbedding.model,
      chunkSettings: { imageIndex: false }
    });
    expect((await datasetRepo.findById({ id: nameOnly._id }))?.vectorModelId).toBeUndefined();
    expect(datasetTrainingMQService.enqueueBatch).not.toHaveBeenCalled();
  });

  it('rejects missing sources, mismatched target types, inactive targets and TTS without a voice before writes', async () => {
    const { activeLlm, disabledLlm, activeTts, activeRerank, invalidTargets } = createModels();
    const noVoice = { ...activeTts, ...modelFields('no-voice'), config: { voices: [] } };
    const sourceStt = STTModelDataSchema.parse({
      ...activeLlm,
      ...modelFields('source-stt'),
      type: ModelTypeEnum.stt,
      config: {}
    });
    const targetStt = STTModelDataSchema.parse({
      ...activeLlm,
      ...modelFields('target-stt'),
      type: ModelTypeEnum.stt,
      config: {}
    });
    addModelTestModel(noVoice);
    addModelTestModel(sourceStt);
    addModelTestModel(targetStt);
    const scan = vi.fn();
    appRepoOverrides.findTeamPublishedAppPointerPage = scan;
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: 'deleted', targetModelId: activeLlm.modelId }]
      })
    ).rejects.toHaveProperty('message', ModelErrEnum.unExist);
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: sourceStt.modelId, targetModelId: targetStt.modelId }]
      })
    ).rejects.toThrow('does not support reference replacement');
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
    await createAIModel({ ...privateTarget, _id: privateTarget.modelId });
    const scan = vi.fn();
    appRepoOverrides.findTeamPublishedAppPointerPage = scan;
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: privateTarget.modelId }]
      })
    ).rejects.toHaveProperty('message', ModelErrEnum.unAuthModel);
    expect(scan).not.toHaveBeenCalled();
  });

  it.each(['version', 'revision'] as const)(
    'stops before writing when the catalogue %s changes during replacement',
    async (changedPart) => {
      const { invalidTargets } = createModels();
      const { appId, published } = await createPublishedApp({
        nodes: [chatNode('original', 'removed-llm')],
        modelIds: ['removed-llm']
      });
      const initial = await modelCatalog.getTeamModelHandle({ teamId: actor.teamId });
      const changed = createModelHandle({
        models: [...initial.getAllModels()],
        configuredDefaultModelIds: {},
        revision: initial.revision + Number(changedPart === 'revision'),
        version: changedPart === 'version' ? 'new-catalog-version' : initial.version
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
      ).resolves.toEqual({
        completed: false,
        error: i18nT('config_model:replace_conditions_changed')
      });
      expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    }
  );

  it.each(['after preparing the app', 'during the final ACL read'] as const)(
    'stops publication when the target is disabled %s',
    async (stage) => {
      const { disabledLlm, activeLlm } = createModels();
      const teamTarget = {
        ...activeLlm,
        ...modelFields('team-app-target'),
        scope: ModelScopeEnum.team,
        teamId: actor.teamId,
        tmbId: actor.tmbId
      };
      await createAIModel({ ...teamTarget, _id: teamTarget.modelId });
      const { appId, published } = await createPublishedApp({
        nodes: [chatNode('original', disabledLlm.modelId)],
        modelIds: [disabledLlm.modelId]
      });
      const disableTarget = () =>
        modelService.updateModelStatus({
          teamId: actor.teamId,
          allTeamMembers: true,
          modelIds: [teamTarget.modelId],
          isActive: false
        });
      const resolveToolKeys = appResourceService.resolveSelectedToolModelKeysResolver;
      const getAuthorizedIds = modelAuth.getAuthorizedModelIds;
      vi.spyOn(appResourceService, 'resolveSelectedToolModelKeysResolver').mockImplementationOnce(
        async (input) => {
          const result = await resolveToolKeys(input);
          if (stage === 'after preparing the app') {
            await disableTarget();
          } else {
            vi.spyOn(modelAuth, 'getAuthorizedModelIds').mockImplementationOnce(async (options) => {
              const ids = await getAuthorizedIds(options);
              await disableTarget();
              return ids;
            });
          }
          return result;
        }
      );

      await expect(
        replaceTeamModelReferences(actor, {
          mode: 'specific',
          replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: teamTarget.modelId }]
        })
      ).resolves.toEqual({
        completed: false,
        error: i18nT('config_model:replace_conditions_changed')
      });
      await expect(findAIModelDocById(teamTarget.modelId)).resolves.toMatchObject({
        isActive: false
      });
      expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
      await expect(countAppVersionDocs({ appId })).resolves.toBe(1);
    }
  );

  it('keeps committed dataset writes and stops before publishing when the owner loses access', async () => {
    const { teamId, tmbId, isRoot } = await getUser('replacement-revoked-owner');
    actor = { teamId, tmbId, isRoot };
    const { disabledLlm, activeLlm } = createModels();
    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '已完成替换',
        agentModelId: disabledLlm.modelId
      }
    });
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('pending', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });
    const datasetsCollection = getDatasetsCollection();
    const update = datasetsCollection.updateOne.bind(datasetsCollection);
    vi.spyOn(datasetsCollection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      await connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .updateOne({ _id: new Types.ObjectId(tmbId) }, { $unset: { role: '' } });
      return result;
    });

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_conditions_changed')
    });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId
    });
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
    await expect(countAppVersionDocs({ appId })).resolves.toBe(1);
  });

  it('stops before embedding rebuild when the owner loses access after the language write', async () => {
    const { teamId, tmbId, isRoot } = await getUser('replacement-revoked-before-rebuild');
    actor = { teamId, tmbId, isRoot };
    const { disabledLlm, disabledEmbedding, activeLlm, activeEmbedding } = createModels();
    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '语言模型已切换，等待重建',
        agentModelId: disabledLlm.modelId,
        vectorModelId: disabledEmbedding.modelId
      }
    });
    const datasetsCollection = getDatasetsCollection();
    const update = datasetsCollection.updateOne.bind(datasetsCollection);
    vi.spyOn(datasetsCollection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      await connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .updateOne({ _id: new Types.ObjectId(tmbId) }, { $unset: { role: '' } });
      return result;
    });

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId },
          { sourceModelId: disabledEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_conditions_changed')
    });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      agentModelId: activeLlm.modelId,
      vectorModelId: disabledEmbedding.modelId
    });
    expect(datasetTrainingMQService.enqueueBatch).not.toHaveBeenCalled();
    await expect(
      findOneTeamAuditDoc({ teamId, event: AuditEventEnum.REPLACE_MODEL_REFERENCES })
    ).resolves.toMatchObject({
      metadata: {
        result: 'partial',
        replacements: [
          `${disabledLlm.name} (${disabledLlm.modelId}) → ${activeLlm.name} (${activeLlm.modelId})`
        ]
      }
    });
  });

  it('stops queued dataset writes when the owner loses access during a concurrent group', async () => {
    const { teamId, tmbId, isRoot } = await getUser('replacement-revoked-with-queued-writes');
    actor = { teamId, tmbId, isRoot };
    const { disabledLlm, activeLlm } = createModels();
    await Promise.all(
      Array.from({ length: 11 }, (_, index) =>
        datasetRepo.create({
          data: {
            teamId: actor.teamId,
            tmbId: actor.tmbId,
            name: `待替换知识库 ${index + 1}`,
            agentModelId: disabledLlm.modelId
          }
        })
      )
    );
    const datasetsCollection = getDatasetsCollection();
    const update = datasetsCollection.updateOne.bind(datasetsCollection);
    vi.spyOn(datasetsCollection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await update(...args);
      await connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .updateOne({ _id: new Types.ObjectId(tmbId) }, { $unset: { role: '' } });
      return result;
    });

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_conditions_changed')
    });
    await expect(
      datasetsCollection.countDocuments({
        teamId: new Types.ObjectId(teamId),
        agentModelId: activeLlm.modelId
      })
    ).resolves.toBe(10);
    await expect(
      datasetsCollection.countDocuments({
        teamId: new Types.ObjectId(teamId),
        agentModelId: disabledLlm.modelId
      })
    ).resolves.toBe(1);
  });

  it('records one replacement audit alongside resource events and revalidates ACL before publishing', async () => {
    const { disabledLlm, activeLlm } = createModels();
    await Promise.all([
      datasetRepo.create({
        data: {
          teamId: actor.teamId,
          tmbId: actor.tmbId,
          name: '审计知识库 A',
          agentModelId: disabledLlm.modelId,
          vlmModelId: disabledLlm.modelId
        }
      }),
      datasetRepo.create({
        data: {
          teamId: actor.teamId,
          tmbId: actor.tmbId,
          name: '审计知识库 B',
          agentModelId: disabledLlm.modelId
        }
      })
    ]);
    await createPublishedApp({
      nodes: [chatNode('app-1', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });
    await createPublishedApp({
      nodes: [chatNode('app-2', disabledLlm.modelId)],
      modelIds: [disabledLlm.modelId]
    });

    const authSpy = vi.spyOn(modelAuth, 'getAuthorizedModelIds');
    const body: ReplaceModelReferencesBody = {
      mode: 'disabled',
      replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
    };
    await expect(replaceTeamModelReferences(actor, body)).resolves.toEqual({ completed: true });

    // 初始化和两个批次各检查一次，两次应用发布前还要分别复验。
    expect(authSpy).toHaveBeenCalledTimes(5);
    await expect(replaceTeamModelReferences(actor, body)).resolves.toEqual({ completed: true });
    const summaries = await findTeamAuditDocs({
      teamId: actor.teamId,
      event: AuditEventEnum.REPLACE_MODEL_REFERENCES
    });
    expect(summaries).toHaveLength(1);
    expect(String(summaries[0].tmbId)).toBe(actor.tmbId);
    expect(summaries[0].timestamp).toBeInstanceOf(Date);
    expect(summaries[0].metadata).toEqual({
      result: 'completed',
      replacements: [
        `${disabledLlm.name} (${disabledLlm.modelId}) → ${activeLlm.name} (${activeLlm.modelId})`
      ]
    });

    await vi.waitFor(async () => {
      const appAudits = await findTeamAuditDocs({
        teamId: actor.teamId,
        event: AuditEventEnum.PUBLISH_APP
      });
      expect(appAudits).toHaveLength(2);

      const datasetAudits = await findTeamAuditDocs({
        teamId: actor.teamId,
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE
      });
      expect(datasetAudits).toHaveLength(3);
    });
  });

  it('preserves unknown rebuild outcomes and keeps the source enabled even after the target ID persists', async () => {
    const { disabledEmbedding, activeEmbedding } = createModels();
    const teamEmbedding = {
      ...disabledEmbedding,
      ...modelFields('team-embedding-source'),
      scope: ModelScopeEnum.team,
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      isActive: true
    };
    await createAIModel({ ...teamEmbedding, _id: teamEmbedding.modelId });

    const dataset = await datasetRepo.create({
      data: {
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        name: '未知结果知识库',
        vectorModelId: teamEmbedding.modelId
      }
    });

    // 1. 事务应答丢失且未落库：保留未知结果。
    vi.spyOn(rebuildDatasetEmbeddingModule, 'rebuildDatasetEmbedding').mockRejectedValueOnce(
      new DbTransactionOutcomeUnknownError(new Error('commit ack lost'))
    );
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: teamEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_outcomes_unconfirmed')
    });

    // 2. 目标 ID 已落库时，提交与审计仍待确认，保留未知结果。
    vi.spyOn(rebuildDatasetEmbeddingModule, 'rebuildDatasetEmbedding').mockImplementationOnce(
      async ({ datasetId, vectorModel }) => {
        await getDatasetsCollection().updateOne(
          { _id: new Types.ObjectId(datasetId) },
          { $set: { vectorModelId: vectorModel.modelId } }
        );
        throw new DbTransactionOutcomeUnknownError(new Error('commit ack lost after persist'));
      }
    );
    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [
          { sourceModelId: teamEmbedding.modelId, targetModelId: activeEmbedding.modelId }
        ]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_outcomes_unconfirmed')
    });
    await expect(datasetRepo.findById({ id: dataset._id })).resolves.toMatchObject({
      vectorModelId: activeEmbedding.modelId
    });
  });

  it('clears expired impact for object model IDs, duplicate input keys, and wrong-type catalog model IDs', async () => {
    const { activeLlm, disabledEmbedding, invalidTargets } = createModels();
    const { appId: objectAppId, published: objectPublished } = await createPublishedApp({
      nodes: [
        chatNode('object-id', { modelId: 'expired-object-llm' }),
        {
          nodeId: 'custom-selector',
          name: 'Custom',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          outputs: [],
          inputs: [
            {
              key: 'model',
              label: 'Malformed Ref',
              renderTypeList: [
                FlowNodeInputTypeEnum.reference,
                FlowNodeInputTypeEnum.selectLLMModel
              ],
              selectedType: FlowNodeInputTypeEnum.reference,
              value: ['upstream', 'model']
            },
            {
              key: 'model',
              label: 'Static',
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
              selectedType: FlowNodeInputTypeEnum.selectLLMModel,
              value: { id: 'expired-dup-llm' }
            },
            {
              key: 'wrongTypeModel',
              label: 'Wrong Type',
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
              selectedType: FlowNodeInputTypeEnum.selectLLMModel,
              value: disabledEmbedding.modelId
            }
          ]
        }
      ],
      modelIds: ['expired-object-llm', 'expired-dup-llm']
    });
    // 模拟历史落库中第一个同名输入的 renderTypeList 畸形为数字，验证同名位置映射不偏移。
    await updateOneAppVersionDoc(
      { _id: objectPublished._id },
      { $set: { 'nodes.1.inputs.0.renderTypeList': 1 } }
    );

    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: true });
    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });
    await expect(getTeamModelImpactSummary({ teamId: actor.teamId })).resolves.toMatchObject({
      appCount: 0,
      items: []
    });

    const saved = await readPublished(objectAppId);
    expect(saved.version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
    expect(saved.version.nodes[1].inputs[0].value).toEqual(['upstream', 'model']);
    expect(saved.version.nodes[1].inputs[1].value).toBe(activeLlm.modelId);
    expect(saved.version.nodes[1].inputs[2].value).toBe(activeLlm.modelId);
    expect(saved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
  });

  it('preserves valid BSON ObjectId models during stale snapshot healing and sibling replacement', async () => {
    const { activeLlm, textLlm, invalidTargets } = createModels();
    const { appId: healAppId, published: healPublished } = await createPublishedApp({
      nodes: [chatNode('bson-valid', new Types.ObjectId(activeLlm.modelId))],
      modelIds: [activeLlm.modelId, 'stale-removed-llm']
    });
    const { appId: mixedAppId } = await createPublishedApp({
      nodes: [
        chatNode('bson-valid-sibling', new Types.ObjectId(textLlm.modelId)),
        chatNode('expired-sibling', 'removed-llm')
      ],
      modelIds: [textLlm.modelId, 'removed-llm']
    });

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });

    const healed = await readPublished(healAppId);
    expect(String(healed.version._id)).toBe(String(healPublished._id));
    expect(healed.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);

    const replaced = await readPublished(mixedAppId);
    expect(String(replaced.version.nodes[0].inputs[0].value)).toBe(textLlm.modelId);
    expect(replaced.version.nodes[1].inputs[0].value).toBe(activeLlm.modelId);
    expect(replaced.version.resources).toEqual(
      [
        { type: 'model', id: activeLlm.modelId },
        { type: 'model', id: textLlm.modelId }
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
  });

  it('replaces numeric and object-id model bindings inside Agent selectedTools configs', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const getDetailSpy = vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail');
    getDetailSpy.mockResolvedValue(
      SystemToolDetailSchema.parse({
        id: 'systemTool-summary',
        version: '1.0.0',
        status: PluginStatusEnum.Normal,
        source: 'system',
        isToolSet: false,
        avatar: '',
        name: { en: 'Summary Tool' },
        intro: { en: 'Summary tool' },
        author: 'FastGPT',
        tags: [],
        currentCost: 0,
        systemKeyCost: 0,
        hasTokenFee: false,
        hasSystemSecret: false,
        systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
        inputSchema: {
          type: 'object',
          properties: {
            summaryModel: {
              type: 'string',
              format: 'modelId'
            }
          }
        }
      })
    );

    try {
      const makeAgentApp = (summaryModel: unknown, resourceId: string) =>
        createPublishedApp({
          nodes: [
            {
              nodeId: 'agent',
              name: 'Agent',
              flowNodeType: FlowNodeTypeEnum.agent,
              outputs: [],
              inputs: [
                {
                  key: NodeInputKeyEnum.selectedTools,
                  label: 'Tools',
                  renderTypeList: [FlowNodeInputTypeEnum.hidden],
                  value: [
                    {
                      id: 'systemTool-summary',
                      source: 'system',
                      inputs: [{ key: 'summaryModel', mode: 'manual' }],
                      config: { summaryModel }
                    }
                  ]
                }
              ]
            }
          ],
          modelIds: [resourceId]
        });

      const { appId: numericAppId } = await makeAgentApp(12345, '12345');
      const { appId: objAppId } = await makeAgentApp(
        { id: 'expired-tool-obj' },
        'expired-tool-obj'
      );

      await expect(
        replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
      ).resolves.toEqual({ completed: true });
      await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({
        exists: false
      });

      for (const appId of [numericAppId, objAppId]) {
        const saved = await readPublished(appId);
        const tools = saved.version.nodes[0].inputs[0].value as Array<{
          config: Record<string, unknown>;
        }>;
        expect(tools[0].config.summaryModel).toBe(activeLlm.modelId);
        expect(saved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
      }
    } finally {
      getDetailSpy.mockRestore();
    }
  });

  it('retries stale snapshot healing when a concurrent publish switches publishedVersionId mid-transaction', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const { appId, published: archivedV1 } = await createPublishedApp({
      nodes: [chatNode('already-valid', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, 'stale-v1-llm']
    });

    const appRepo = injectRepo(AppRepoToken);
    const realFindActivePublishedLockById = appRepo.findActivePublishedLockById.bind(appRepo);
    let injected = false;
    let concurrentV2Id = '';
    appRepoOverrides.findActivePublishedLockById = vi.fn(async (params) => {
      const doc = await realFindActivePublishedLockById(params);
      if (
        !injected &&
        doc &&
        doc._id === appId &&
        doc.publishedVersionId === String(archivedV1._id)
      ) {
        injected = true;
        const v2 = await createAppVersionDoc({
          appId,
          tmbId: actor.tmbId,
          versionName: '并发发布版本',
          isPublish: true,
          nodes: [chatNode('v2-expired', 'concurrent-expired-llm')],
          edges: [],
          resources: [{ type: 'model', id: 'concurrent-expired-llm' }]
        });
        concurrentV2Id = String(v2._id);
        await updateOneAppDoc({
          filter: { _id: appId },
          update: { $set: { publishedVersionId: v2._id, updateTime: new Date(Date.now() + 1000) } }
        });
      }
      return doc;
    });

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    expect(injected).toBe(true);
    // 已归档的 v1 未被误改写，当前发布版本已基于 v2 完成失效模型替换。
    const archivedAfter = await findOneAppVersionDoc({ _id: archivedV1._id });
    expect(archivedAfter?.resources).toEqual([
      { type: 'model', id: activeLlm.modelId },
      { type: 'model', id: 'stale-v1-llm' }
    ]);
    const current = await readPublished(appId);
    expect(String(current.version._id)).not.toBe(String(archivedV1._id));
    expect(String(current.version._id)).not.toBe(concurrentV2Id);
    expect(current.version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
    expect(current.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });
  });

  it('heals stale resources snapshots in-place without promoting unauthorized workflow resources', async () => {
    const { activeLlm, textLlm, invalidTargets } = createModels();
    const app = await insertAppDoc({
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      type: AppTypeEnum.workflow,
      name: '脏快照应用'
    });
    const appId = String(app._id);
    const published = await createAppVersionDoc({
      appId,
      tmbId: actor.tmbId,
      versionName: '历史版本',
      isPublish: true,
      nodes: [
        chatNode('authorized', activeLlm.modelId),
        chatNode('unlisted-in-baseline', textLlm.modelId),
        {
          nodeId: 'dataset-search',
          name: 'Search',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Datasets',
              renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
              value: [{ datasetId: 'unlisted-dataset' }]
            }
          ]
        }
      ],
      edges: [],
      resources: [
        { type: 'dataset', id: 'authorized-dataset' },
        { type: 'model', id: activeLlm.modelId },
        { type: 'model', id: 'stale-removed-llm' }
      ]
    });
    await updateOneAppDoc({
      filter: { _id: appId },
      update: { $set: { publishedVersionId: published._id } }
    });

    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: true });
    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });

    const saved = await readPublished(appId);
    // 脏快照原地收敛，不新增发布版本也不提权写入基线外的模型/知识库。
    expect(String(saved.version._id)).toBe(String(published._id));
    await expect(countAppVersionDocs({ appId })).resolves.toBe(1);
    expect(saved.version.resources).toEqual([
      { type: 'dataset', id: 'authorized-dataset' },
      { type: 'model', id: activeLlm.modelId }
    ]);
  });

  it('heals stale resources snapshots in-place even when app doc misses name and has unknown type or null updateTime', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const app = await insertAppDoc({
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      type: AppTypeEnum.workflow,
      name: '待剔除名称应用'
    });
    const appId = String(app._id);
    const published = await createAppVersionDoc({
      appId,
      tmbId: actor.tmbId,
      versionName: '历史版本',
      isPublish: true,
      nodes: [chatNode('authorized', activeLlm.modelId)],
      edges: [],
      resources: [
        { type: 'model', id: activeLlm.modelId },
        { type: 'model', id: 'stale-removed-llm' }
      ]
    });
    await updateOneAppDoc({
      filter: { _id: appId },
      update: {
        $set: {
          publishedVersionId: published._id,
          type: 'legacy_unknown_type',
          updateTime: null
        },
        $unset: { name: '' }
      }
    });
    expect(await getAppCollection().findOne({ _id: app._id })).not.toHaveProperty('name');

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const saved = await findOneAppVersionDoc({ _id: published._id });
    expect(saved?.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
  });

  it('reports failure instead of completed when matched references cannot be replaced', async () => {
    const { disabledLlm, activeLlm } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [
        {
          nodeId: 'search',
          name: 'Search',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSearchUsingReRank,
              label: 'Use rerank',
              renderTypeList: [FlowNodeInputTypeEnum.switch],
              value: true
            },
            {
              key: NodeInputKeyEnum.datasetSearchRerankModelId,
              label: 'Rerank',
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
              value: disabledLlm.modelId
            }
          ]
        }
      ],
      modelIds: [disabledLlm.modelId]
    });

    await expect(
      replaceTeamModelReferences(actor, {
        mode: 'specific',
        replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
      })
    ).resolves.toEqual({
      completed: false,
      error: i18nT('config_model:replace_references_failed')
    });
    expect(String((await readPublished(appId)).version._id)).toBe(String(published._id));
  });

  it('does not resurrect deleted snapshot model ids during concurrent in-place heals', async () => {
    const { activeLlm, disabledLlm, upcomingLlm } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('valid', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, disabledLlm.modelId, upcomingLlm.modelId]
    });

    // 拦截两次并发请求在事务外读取到同一份旧快照，再依次提交原地清理，验证后提交者不会复活先删项。
    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindWorkflow = appVersionRepo.findWorkflowByIdAndAppId.bind(appVersionRepo);
    let initialWorkflowReads = 0;
    let releaseBarrier!: () => void;
    const bothReadBarrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    appVersionRepoOverrides.findWorkflowByIdAndAppId = vi.fn(async (params) => {
      const doc = await realFindWorkflow(params);
      if (params.id === String(published._id) && initialWorkflowReads < 2) {
        initialWorkflowReads++;
        if (initialWorkflowReads === 2) releaseBarrier();
        await bothReadBarrier;
      }
      return doc;
    });

    try {
      const [firstResult, secondResult] = await Promise.all([
        replaceTeamModelReferences(actor, {
          mode: 'specific',
          replacements: [{ sourceModelId: disabledLlm.modelId, targetModelId: activeLlm.modelId }]
        }),
        replaceTeamModelReferences(actor, {
          mode: 'specific',
          replacements: [{ sourceModelId: upcomingLlm.modelId, targetModelId: activeLlm.modelId }]
        })
      ]);
      expect(firstResult).toEqual({ completed: true });
      expect(secondResult).toEqual({ completed: true });
    } finally {
      resetDalRepoOverrides(appVersionRepoOverrides);
    }

    expect(initialWorkflowReads).toBe(2);
    const saved = await readPublished(appId);
    expect(String(saved.version._id)).toBe(String(published._id));
    expect(saved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
    await expect(
      hasTeamModelImpact({
        teamId: actor.teamId,
        modelIds: [disabledLlm.modelId, upcomingLlm.modelId]
      })
    ).resolves.toEqual({ exists: false });
  });

  it('aligns snapshot removals and additions with enabled post-rewrite slots', async () => {
    const { activeLlm, textLlm, activeRerank, invalidTargets } = createModels();

    const { appId: mismatchRemovedAppId } = await createPublishedApp({
      nodes: [chatNode('wrong-type', activeRerank.modelId), chatNode('missing', 'expired-llm')],
      modelIds: [activeRerank.modelId, 'expired-llm']
    });
    const { appId: mismatchRetainedAppId } = await createPublishedApp({
      nodes: [
        chatNode('wrong-type', activeRerank.modelId),
        chatNode('missing', 'expired-llm'),
        {
          nodeId: 'dataset-search',
          name: 'Dataset Search',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Datasets',
              renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
              value: [{ datasetId: 'ds-1' }]
            },
            {
              key: NodeInputKeyEnum.datasetSearchUsingReRank,
              label: 'Using Rerank',
              renderTypeList: [FlowNodeInputTypeEnum.switch],
              value: true
            },
            {
              key: NodeInputKeyEnum.datasetSearchRerankModelId,
              label: 'Rerank Model',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: activeRerank.modelId
            }
          ]
        }
      ],
      modelIds: [activeRerank.modelId, 'expired-llm']
    });
    const { appId: disabledFeatureAppId } = await createPublishedApp({
      nodes: [chatNode('valid', textLlm.modelId)],
      chatConfig: {
        questionGuide: {
          open: false,
          modelId: 'expired-qg-llm'
        }
      },
      modelIds: [textLlm.modelId, 'expired-qg-llm']
    });

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const mismatchRemoved = await readPublished(mismatchRemovedAppId);
    expect(mismatchRemoved.version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
    expect(mismatchRemoved.version.nodes[1].inputs[0].value).toBe(activeLlm.modelId);
    expect(mismatchRemoved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);

    const mismatchRetained = await readPublished(mismatchRetainedAppId);
    expect(mismatchRetained.version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
    expect(mismatchRetained.version.resources).toEqual(
      [
        { type: 'model', id: activeLlm.modelId },
        { type: 'model', id: activeRerank.modelId }
      ].sort((a, b) => a.id.localeCompare(b.id))
    );

    const disabledFeature = await readPublished(disabledFeatureAppId);
    expect(disabledFeature.version.chatConfig?.questionGuide?.modelId).toBe(activeLlm.modelId);
    expect(disabledFeature.version.resources).toEqual([{ type: 'model', id: textLlm.modelId }]);
  });

  it('replaces models in published versions carrying legacy null fields, lafModule, and legacy HTTP toolset metadata', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('legacy-chat', 'expired-llm')],
      modelIds: ['expired-llm']
    });

    await updateOneAppVersionDoc(
      { _id: published._id },
      {
        $set: {
          nodes: [
            {
              ...chatNode('legacy-chat', 'expired-llm'),
              position: null,
              toolConfig: null
            },
            {
              nodeId: 'legacy-laf-node',
              name: 'Legacy Laf',
              flowNodeType: 'lafModule',
              position: null,
              toolConfig: null,
              inputs: [],
              outputs: []
            },
            {
              nodeId: 'legacy-http-toolset',
              name: 'Legacy HTTP ToolSet',
              flowNodeType: FlowNodeTypeEnum.toolSet,
              inputs: [],
              outputs: [],
              toolConfig: {
                httpToolSet: {
                  toolList: [{ name: 'search', description: 'Search tool' }],
                  customHeaders: false,
                  headerSecret: { Authorization: { value: '', secret: 'enc-token' } }
                }
              }
            }
          ]
        }
      }
    );

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });

    const saved = await readPublished(appId);
    expect(String(saved.version._id)).not.toBe(String(published._id));
    expect(saved.version.nodes[0].inputs[0].value).toBe(activeLlm.modelId);
    expect(saved.version.nodes).toMatchObject([
      {
        nodeId: 'legacy-chat',
        position: null,
        toolConfig: null
      },
      {
        nodeId: 'legacy-laf-node',
        flowNodeType: 'lafModule',
        position: null,
        toolConfig: null
      },
      {
        nodeId: 'legacy-http-toolset',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        toolConfig: {
          httpToolSet: {
            toolList: [{ name: 'search', description: 'Search tool' }],
            customHeaders: false,
            headerSecret: { Authorization: { value: '', secret: 'enc-token' } }
          }
        }
      }
    ]);
    expect(saved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
  });

  it('replaces models in historical versions without stripping nameless nodes, extra edge fields, handle-less edges, or reference snapshots', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('v2-chat', 'expired-llm')],
      modelIds: ['expired-llm']
    });

    const { name: _omittedName, ...namelessV2Chat } = chatNode('v2-chat', 'expired-llm');
    const rawLegacyNodes = [
      {
        ...namelessV2Chat,
        // V2 存量聊天节点缺少 name，并携带历史附加字段
        legacyExtra: { preserved: true, level: 2 }
      },
      {
        nodeId: 'legacy-end',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      }
    ];
    const rawLegacyEdges = [
      {
        id: 'legacy-edge-1',
        source: 'legacy-end',
        sourceHandle: 'legacy-end-source-right',
        target: 'v2-chat',
        targetHandle: 'v2-chat-target-left',
        customEdgeMeta: 'keep-me'
      },
      {
        // 历史缺 handle 旧边
        source: 'legacy-end',
        target: 'v2-chat'
      }
    ];
    const rawReferenceSnapshots = [
      {
        reference: ['removed-node', 'result'],
        sourceLabel: 'Historical Node',
        outputLabel: 'Result'
      }
    ];

    const legacyUpdateRes = await getAppVersionCollection().updateOne(
      { _id: new Types.ObjectId(String(published._id)) },
      {
        $set: {
          nodes: rawLegacyNodes,
          edges: rawLegacyEdges,
          referenceSnapshots: rawReferenceSnapshots
        }
      }
    );
    expect(legacyUpdateRes.modifiedCount).toBe(1);

    // 对照基线：该历史版本可被 getAppVersionById 正常读取
    const readableBefore = await getAppVersionById({ appId, versionId: String(published._id) });
    expect(readableBefore.nodes).toHaveLength(2);

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const saved = await readPublished(appId);
    expect(String(saved.version._id)).not.toBe(String(published._id));

    const rawAfter = await getAppVersionCollection().findOne({
      _id: new Types.ObjectId(String(saved.version._id))
    });
    expect(rawAfter).not.toBeNull();
    // 仅目标模型被替换，其余节点、连线（含附加 id 与缺 handle 旧边）与 referenceSnapshots 在 BSON 层面保持完全一致
    expect(rawAfter?.nodes).toEqual([
      {
        ...rawLegacyNodes[0],
        inputs: [
          {
            ...rawLegacyNodes[0].inputs[0],
            value: activeLlm.modelId
          }
        ]
      },
      rawLegacyNodes[1]
    ]);
    const rawFirstNode: unknown = Array.isArray(rawAfter?.nodes) ? rawAfter.nodes[0] : undefined;
    expect(
      typeof rawFirstNode === 'object' &&
        rawFirstNode !== null &&
        !Object.hasOwn(rawFirstNode, 'name')
    ).toBe(true);
    expect(rawAfter?.edges).toEqual(rawLegacyEdges);
    expect(rawAfter?.referenceSnapshots).toEqual(rawReferenceSnapshots);
    expect(rawAfter?.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
  });

  it('preserves recoverable tool resources with nullable toolNames across both derived publish and in-place heal', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const toolId = String(new Types.ObjectId());
    const datasetId = String(new Types.ObjectId());

    const { appId: publishAppId, published: publishVersion } = await createPublishedApp({
      nodes: [chatNode('chat-rewrite', 'expired-llm')],
      modelIds: ['expired-llm']
    });
    const { appId: inPlaceAppId, published: inPlaceVersion } = await createPublishedApp({
      nodes: [chatNode('chat-inplace', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, 'expired-llm']
    });

    const publishUpdateRes = await getAppVersionCollection().updateOne(
      { _id: new Types.ObjectId(String(publishVersion._id)) },
      {
        $set: {
          resources: [
            { type: 'model', id: 'expired-llm' },
            { type: 'tool', id: toolId, data: { toolNames: ['search', null] } },
            { type: 'dataset', id: datasetId }
          ]
        }
      }
    );
    expect(publishUpdateRes.modifiedCount).toBe(1);
    const inPlaceUpdateRes = await getAppVersionCollection().updateOne(
      { _id: new Types.ObjectId(String(inPlaceVersion._id)) },
      {
        $set: {
          resources: [
            { type: 'model', id: activeLlm.modelId },
            { type: 'model', id: 'expired-llm' },
            { type: 'tool', id: toolId, data: { toolNames: ['search', null] } }
          ]
        }
      }
    );
    expect(inPlaceUpdateRes.modifiedCount).toBe(1);

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const publishSaved = await readPublished(publishAppId);
    expect(String(publishSaved.version._id)).not.toBe(String(publishVersion._id));
    expect(publishSaved.version.resources).toEqual([
      { type: 'dataset', id: datasetId },
      { type: 'model', id: activeLlm.modelId },
      { type: 'tool', id: toolId, data: { toolNames: ['search'] } }
    ]);

    const inPlaceSaved = await readPublished(inPlaceAppId);
    expect(String(inPlaceSaved.version._id)).toBe(String(inPlaceVersion._id));
    expect(inPlaceSaved.version.resources).toEqual([
      { type: 'model', id: activeLlm.modelId },
      { type: 'tool', id: toolId, data: { toolNames: ['search'] } }
    ]);
  });

  it('does not widen unrecoverable explicit tool scopes to whole-toolset authorization across derived publish and in-place heal', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const wholeToolId = String(new Types.ObjectId());
    const emptyScopeToolId = String(new Types.ObjectId());
    const recoverableToolId = String(new Types.ObjectId());
    const objectScopeToolId = String(new Types.ObjectId());
    const stringScopeToolId = String(new Types.ObjectId());
    const nullItemsToolId = String(new Types.ObjectId());
    const invalidDataToolId = String(new Types.ObjectId());

    const storedToolResources = [
      { type: 'tool', id: wholeToolId },
      { type: 'tool', id: emptyScopeToolId, data: { toolNames: [] } },
      { type: 'tool', id: recoverableToolId, data: { toolNames: ['search', null] } },
      {
        type: 'tool',
        id: objectScopeToolId,
        data: { toolNames: { allow: 'search' } }
      },
      { type: 'tool', id: stringScopeToolId, data: { toolNames: 'search' } },
      { type: 'tool', id: nullItemsToolId, data: { toolNames: [null, ''] } },
      { type: 'tool', id: invalidDataToolId, data: 'search' }
    ];

    const { appId: publishAppId, published: publishVersion } = await createPublishedApp({
      nodes: [chatNode('chat-rewrite-scope', 'expired-llm')],
      modelIds: ['expired-llm']
    });
    const { appId: inPlaceAppId, published: inPlaceVersion } = await createPublishedApp({
      nodes: [chatNode('chat-inplace-scope', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, 'expired-llm']
    });

    const publishUpdateRes = await getAppVersionCollection().updateOne(
      { _id: new Types.ObjectId(String(publishVersion._id)) },
      {
        $set: {
          resources: [{ type: 'model', id: 'expired-llm' }, ...storedToolResources]
        }
      }
    );
    expect(publishUpdateRes.modifiedCount).toBe(1);
    const inPlaceUpdateRes = await getAppVersionCollection().updateOne(
      { _id: new Types.ObjectId(String(inPlaceVersion._id)) },
      {
        $set: {
          resources: [
            { type: 'model', id: activeLlm.modelId },
            { type: 'model', id: 'expired-llm' },
            ...storedToolResources
          ]
        }
      }
    );
    expect(inPlaceUpdateRes.modifiedCount).toBe(1);

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const expectedResources: AppResourcesType = (
      [
        { type: 'model', id: activeLlm.modelId },
        { type: 'tool', id: wholeToolId },
        { type: 'tool', id: emptyScopeToolId },
        { type: 'tool', id: recoverableToolId, data: { toolNames: ['search'] } }
      ] satisfies AppResourcesType
    ).sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));

    const assertPermissionBoundary = (resources: AppResourcesType) => {
      expect(resources).toEqual(expectedResources);

      const context = createWorkflowResourceContext({ resources });
      const allSubTools = [{ name: 'search' }, { name: 'delete' }];

      // 合法整组授权与空数组整组授权保持整组权限
      expect(
        hasWorkflowResource({ context, type: 'tool', id: wholeToolId, toolName: 'delete' })
      ).toBe(true);
      expect(filterWorkflowToolList({ context, appId: wholeToolId, tools: allSubTools })).toEqual(
        allSubTools
      );
      expect(
        hasWorkflowResource({ context, type: 'tool', id: emptyScopeToolId, toolName: 'delete' })
      ).toBe(true);

      // 可恢复子工具数组仅授权恢复出的子集
      expect(
        hasWorkflowResource({ context, type: 'tool', id: recoverableToolId, toolName: 'search' })
      ).toBe(true);
      expect(
        hasWorkflowResource({ context, type: 'tool', id: recoverableToolId, toolName: 'delete' })
      ).toBe(false);
      expect(
        filterWorkflowToolList({ context, appId: recoverableToolId, tools: allSubTools })
      ).toEqual([{ name: 'search' }]);

      // 所有显式不可恢复范围均不得扩大为整组授权
      for (const blockedToolId of [
        objectScopeToolId,
        stringScopeToolId,
        nullItemsToolId,
        invalidDataToolId
      ]) {
        expect(
          hasWorkflowResource({ context, type: 'tool', id: blockedToolId, toolName: 'search' })
        ).toBe(false);
        expect(
          hasWorkflowResource({ context, type: 'tool', id: blockedToolId, toolName: 'delete' })
        ).toBe(false);
      }
    };

    const publishSaved = await readPublished(publishAppId);
    expect(String(publishSaved.version._id)).not.toBe(String(publishVersion._id));
    assertPermissionBoundary(publishSaved.version.resources ?? []);

    const inPlaceSaved = await readPublished(inPlaceAppId);
    expect(String(inPlaceSaved.version._id)).toBe(String(inPlaceVersion._id));
    assertPermissionBoundary(inPlaceSaved.version.resources ?? []);
  });

  it('falls back on non-Date legacy updateTime during in-place resource cleanup and heals updateTime to a valid Date', async () => {
    const { activeLlm, invalidTargets } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('chat-legacy-update-time', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, 'expired-llm']
    });

    await connectionMongo.connection
      .db!.collection(APP_COLLECTION_NAME)
      .updateOne(
        { _id: new Types.ObjectId(appId) },
        { $set: { updateTime: '2026-01-01T00:00:00.000Z' } }
      );

    await expect(
      replaceTeamModelReferences(actor, { mode: 'invalid', replacements: invalidTargets })
    ).resolves.toEqual({ completed: true });

    const saved = await readPublished(appId);
    expect(String(saved.version._id)).toBe(String(published._id));
    expect(saved.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);
    const updatedApp = await findAppById(appId);
    expect(updatedApp?.updateTime).toBeInstanceOf(Date);
    await expect(hasTeamModelImpact({ teamId: actor.teamId })).resolves.toEqual({ exists: false });
  });

  it('accepts uppercase 24-hex expectedVersionId in createPublishedAppVersionIfCurrent and updatePublishedAppVersionResourcesIfCurrent', async () => {
    const { activeLlm } = createModels();
    const { appId, published } = await createPublishedApp({
      nodes: [chatNode('uppercase-version', activeLlm.modelId)],
      modelIds: [activeLlm.modelId, 'expired-llm']
    });
    const upperInitialId = String(published._id).toUpperCase();

    await runInTransaction(
      (tx) =>
        updatePublishedAppVersionResourcesIfCurrent({
          teamId: actor.teamId,
          appId,
          expectedVersionId: upperInitialId,
          updateResources: () => [{ type: 'model', id: activeLlm.modelId }],
          tx
        }),
      { repos: [AppRepoToken, AppVersionRepoToken] }
    );

    const afterInPlace = await readPublished(appId);
    expect(String(afterInPlace.version._id)).toBe(String(published._id));
    expect(afterInPlace.version.resources).toEqual([{ type: 'model', id: activeLlm.modelId }]);

    const updatedApp = await runInTransaction(
      (tx) =>
        createPublishedAppVersionIfCurrent({
          teamId: actor.teamId,
          appId,
          expectedVersionId: upperInitialId,
          version: {
            tmbId: actor.tmbId,
            nodes: afterInPlace.version.nodes,
            chatConfig: afterInPlace.version.chatConfig,
            versionName: 'Uppercase pointer publish'
          },
          updateResources: () => [{ type: 'model', id: activeLlm.modelId }],
          tx
        }),
      { repos: [AppRepoToken, AppVersionRepoToken] }
    );
    expect(updatedApp._id).toBe(appId);

    const afterPublish = await readPublished(appId);
    expect(String(afterPublish.version._id)).not.toBe(String(published._id));

    await expect(
      runInTransaction(
        (tx) =>
          updatePublishedAppVersionResourcesIfCurrent({
            teamId: actor.teamId,
            appId,
            expectedVersionId: 'not-an-object-id',
            updateResources: () => [],
            tx
          }),
        { repos: [AppRepoToken, AppVersionRepoToken] }
      )
    ).rejects.toThrow(PublishedAppVersionConflictError);

    await expect(
      runInTransaction(
        (tx) =>
          createPublishedAppVersionIfCurrent({
            teamId: actor.teamId,
            appId,
            expectedVersionId: upperInitialId,
            version: {
              tmbId: actor.tmbId,
              nodes: afterPublish.version.nodes,
              chatConfig: afterPublish.version.chatConfig,
              versionName: 'Stale pointer publish'
            },
            updateResources: () => [],
            tx
          }),
        { repos: [AppRepoToken, AppVersionRepoToken] }
      )
    ).rejects.toThrow(PublishedAppVersionConflictError);
  });
});
