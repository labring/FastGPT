import { findDatasetRawDoc, getDatasetRawCollection } from '@test/utils/datasetModelIssueFixture';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { SystemToolDetailSchema } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { SystemMigrationStatusEnum as Status } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import {
  findAIModelDocById,
  getAIModelCollection,
  insertAIModelCatalogRawDoc
} from '@test/utils/aiModelFixture';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import { findAppById } from '@test/utils/appFixture';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { findDatasetDataDocById, insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import {
  countAppVersionDocs,
  findOneAppVersionDoc,
  getAppVersionCollection
} from '@test/utils/appVersionFixture';
import arabicMessages from '@fastgpt/web/i18n/ar/system_migration.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemMigrationContext } from '@/migration/registry';
import { cleanupInvalidModelsAndInitIssues } from '@/migration/tasks/4190/20261208_cleanup_invalid_models_and_init_issues';
import { loadModelMigrationErrorTranslations } from '@/migration/tasks/4190/20261208_cleanup_invalid_models_and_init_issues/errors';
import { createBatchWriter } from '@/migration/tasks/4190/20261208_cleanup_invalid_models_and_init_issues/service';
import { getTeamModelImpactSummary } from '@/service/core/ai/model/references/impact';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const migrationId = '20261208_cleanup_invalid_models_and_init_issues';
const placeholderId = '0000000000000000000000e1';
const modelId = () => String(new Types.ObjectId());

const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  let failures: SystemMigrationFailedRecord[] = [];
  const context = {
    migrationId,
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint ? schema.parse(structuredClone(checkpoint)) : undefined,
    getFailedRecords: async () => structuredClone(failures),
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    reportFailedRecords: vi.fn(async (records: SystemMigrationFailedRecord[]) => {
      failures = structuredClone(records);
    }),
    assertActive: vi.fn(async () => undefined),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async () => undefined),
    fail: vi.fn(async ({ message, failedRecords }: SystemMigrationFailureInput): Promise<never> => {
      failures = structuredClone(failedRecords ?? failures);
      throw new Error(message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;
  return { context, failures: () => failures };
};

const seedModel = async (
  type: ModelTypeEnum,
  {
    _id = new Types.ObjectId(),
    session,
    config,
    ...fields
  }: {
    _id?: Types.ObjectId;
    session?: ClientSession;
    config?: Record<string, unknown>;
    isActive?: boolean;
    isUpcomingDeprecation?: boolean;
    model?: string;
    deleteTime?: Date;
    teamId?: Types.ObjectId;
  } = {}
) => {
  const configs = {
    [ModelTypeEnum.llm]: { maxContext: 16000, maxResponse: 4000, quoteMaxToken: 12000 },
    [ModelTypeEnum.embedding]: { defaultToken: 256, maxToken: 512 },
    [ModelTypeEnum.rerank]: {},
    [ModelTypeEnum.tts]: {},
    [ModelTypeEnum.stt]: {}
  };
  await getAIModelCollection().insertOne(
    {
      _id,
      type,
      model: String(_id),
      name: String(_id),
      provider: 'OpenAI',
      scope: fields.teamId ? ModelScopeEnum.team : ModelScopeEnum.system,
      isActive: true,
      config: { ...configs[type], ...config },
      ...fields
    },
    { session }
  );
  return String(_id);
};

const seedDefaults = async (slots?: {
  vision?: boolean;
  emptyVoice?: boolean;
  datasetTextLLM?: string;
  extraDefaults?: Record<string, unknown>;
}) => {
  const llm = await seedModel(ModelTypeEnum.llm);
  const tts = await seedModel(ModelTypeEnum.tts, {
    config: {
      voices: [
        { label: 'Empty', value: ' ' },
        { label: 'Default', value: slots?.emptyVoice ? '' : 'default-voice' }
      ]
    }
  });
  const rerank = await seedModel(ModelTypeEnum.rerank);
  const embedding = await seedModel(ModelTypeEnum.embedding);
  const vision = slots?.vision
    ? await seedModel(ModelTypeEnum.llm, { config: { vision: true } })
    : undefined;
  const defaults: ModelDefaultIds = {
    llm,
    tts,
    rerank,
    embedding,
    ...(slots?.datasetTextLLM ? { datasetTextLLM: slots.datasetTextLLM } : {}),
    ...(vision ? { datasetImageLLM: vision } : {})
  };
  await insertAIModelCatalogRawDoc({
    scope: ModelScopeEnum.system,
    defaultModelIds: { ...defaults, ...slots?.extraDefaults }
  });
  return { llm, embedding, rerank, tts, vision };
};

const chatNode = (modelId: unknown): StoreNodeItemType => ({
  nodeId: 'chat',
  name: 'chat',
  flowNodeType: FlowNodeTypeEnum.chatNode,
  inputs: [
    {
      key: NodeInputKeyEnum.aiModelId,
      label: 'Model',
      value: modelId,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
    }
  ],
  outputs: []
});

const addVersion = async (fields: Record<string, unknown> = {}) =>
  (
    await getAppVersionCollection().insertOne({
      _id: new Types.ObjectId(),
      appId: new Types.ObjectId(),
      tmbId: String(new Types.ObjectId()),
      time: new Date(),
      nodes: [],
      edges: [],
      chatConfig: {},
      resources: [],
      versionName: 'Saved Version',
      ...fields
    })
  ).insertedId;

const addDataset = async (teamId: Types.ObjectId, fields: Record<string, unknown> = {}) =>
  (
    await getDatasetRawCollection().insertOne({
      teamId,
      tmbId: new Types.ObjectId(),
      type: DatasetTypeEnum.dataset,
      name: 'Knowledge Base',
      ...fields
    })
  ).insertedId;

beforeEach(() => {
  const options = new Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    ...options,
    locale: 'ar-SA'
  });
});
afterEach(() => vi.restoreAllMocks());

describe('existing model reference migration on a MongoDB replica set', () => {
  it.each([
    { mode: 'disabled explicit default', expectedSlot: 'llm' },
    { mode: 'no usable voice', expectedSlot: 'tts' },
    { mode: 'invalid knowledge base VLM', expectedSlot: 'datasetImageLLM' },
    { mode: 'invalid legacy knowledge base VLM', expectedSlot: 'datasetImageLLM' }
  ])('fails preflight without business writes for $mode', async ({ mode, expectedSlot }) => {
    const defaults = await seedDefaults({ emptyVoice: mode === 'no usable voice' });
    if (mode === 'disabled explicit default') {
      // 存在有效的运行时回退模型时，错误的显式配置仍需管理员先修复。
      await seedModel(ModelTypeEnum.llm);
      await getAIModelCollection().updateOne(
        { _id: new Types.ObjectId(defaults.llm) },
        { $set: { isActive: false } }
      );
    }
    const missing = modelId();
    const versionId = await addVersion({ nodes: [chatNode(missing)] });
    const datasetId = await addDataset(new Types.ObjectId(), {
      agentModelId: missing,
      ...(mode === 'invalid knowledge base VLM' ? { vlmModelId: defaults.llm } : {}),
      ...(mode === 'invalid legacy knowledge base VLM' ? { vlmModel: defaults.llm } : {})
    });
    const { context } = createContext();
    const writes = [
      vi.spyOn(getAppVersionCollection(), 'bulkWrite'),
      vi.spyOn(getDatasetRawCollection(), 'bulkWrite'),
      vi.spyOn(connectionMongo.connection.collection('apps'), 'bulkWrite')
    ];
    const message = arabicMessages[
      'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.missingDefaultModel'
    ].replace('{{slot}}', expectedSlot);
    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(message);
    expect(context.fail).toHaveBeenCalledWith({ message });
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(context.saveCheckpoint).not.toHaveBeenCalled();
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      nodes: [chatNode(missing)]
    });
    expect(await findDatasetRawDoc(datasetId)).toMatchObject({ agentModelId: missing });
  });

  it('rewrites published, historical and draft slots, repairs resources and initializes issues idempotently', async () => {
    const defaults = await seedDefaults({ vision: true });
    await getAIModelCollection().updateOne(
      { _id: new Types.ObjectId(defaults.embedding) },
      { $set: { isActive: false } }
    );
    const teamId = new Types.ObjectId();
    const appId = new Types.ObjectId();
    const disabled = await seedModel(ModelTypeEnum.llm, { isActive: false, teamId });
    const upcoming = await seedModel(ModelTypeEnum.llm, { isUpcomingDeprecation: true });
    const deletedTts = await seedModel(ModelTypeEnum.tts, { deleteTime: new Date() });
    const ghost = modelId();
    const datasetResource = { type: 'dataset', id: modelId() };
    const publishedVersionId = await addVersion({
      appId,
      isPublish: true,
      nodes: [chatNode(disabled)],
      chatConfig: { ttsConfig: { type: 'model', modelId: deletedTts, voice: 'old-voice' } },
      resources: [datasetResource, { type: 'model', id: ghost }]
    });
    const historicalId = await addVersion({
      appId,
      isPublish: true,
      nodes: [chatNode(defaults.embedding)],
      resources: []
    });
    const legacySkill = modelId();
    const draftId = await addVersion({
      appId,
      isAutoSave: true,
      nodes: [chatNode(modelId())],
      resourceRefs: { skillIds: [legacySkill] }
    });
    await getAppVersionCollection().updateOne({ _id: draftId }, { $unset: { resources: '' } });
    const staleId = await addVersion({
      nodes: [chatNode(defaults.llm)],
      resources: [{ type: 'model', id: ghost }]
    });
    await connectionMongo.connection.collection('apps').insertOne({
      _id: appId,
      publishedVersionId,
      teamId,
      tmbId: new Types.ObjectId(),
      type: AppTypeEnum.workflow
    });
    const datasetId = await addDataset(teamId, {
      agentModelId: upcoming,
      vlmModelId: defaults.llm,
      vectorModelId: ghost,
      modelIssues: [
        { modelId: upcoming, status: 'disabled', slot: 'agent' },
        { modelId: upcoming, status: 'disabled', slot: 'legacy-slot' }
      ]
    });
    const folderId = await addDataset(teamId, {
      type: DatasetTypeEnum.folder,
      vectorModelId: ghost
    });
    const invalidLegacyId = await addDataset(teamId, { vectorModel: 'missing-legacy-embedding' });
    const oldVectorIndexes = [
      { type: DatasetDataIndexTypeEnum.custom, text: 'Existing chunk', dataId: modelId() }
    ];
    const existingData = await insertDatasetDataDoc({
      teamId,
      tmbId: new Types.ObjectId(),
      datasetId: invalidLegacyId,
      collectionId: new Types.ObjectId(),
      q: 'Existing chunk',
      indexes: oldVectorIndexes
    });
    const validLegacyId = await addDataset(teamId, { vectorModel: defaults.embedding });
    const healthyId = await addDataset(teamId, {
      agentModelId: defaults.llm,
      modelIssues: [{ modelId: disabled, status: 'disabled', slot: 'legacy-slot' }]
    });

    const { context } = createContext();
    await expect(cleanupInvalidModelsAndInitIssues(context)).resolves.toEqual({
      versions: 4,
      datasets: 4,
      apps: 1
    });
    expect(await findOneAppVersionDoc({ _id: publishedVersionId })).toMatchObject({
      nodes: [chatNode(disabled)],
      chatConfig: { ttsConfig: { modelId: defaults.tts, voice: 'default-voice' } },
      resources: [
        datasetResource,
        { type: 'model', id: defaults.tts },
        { type: 'model', id: disabled }
      ]
    });
    for (const _id of [historicalId, staleId]) {
      expect(await findOneAppVersionDoc({ _id: _id })).toMatchObject({
        nodes: [chatNode(defaults.llm)],
        resources: [{ type: 'model', id: defaults.llm }]
      });
    }
    expect(await findOneAppVersionDoc({ _id: draftId })).toMatchObject({
      nodes: [chatNode(defaults.llm)],
      resources: [
        { type: 'model', id: defaults.llm },
        { type: 'skill', id: legacySkill }
      ]
    });
    expect(await countAppVersionDocs()).toBe(4);
    expect(await findAppById(appId)).toMatchObject({
      publishedVersionId,
      modelIssues: [{ modelId: disabled, status: 'disabled' }]
    });
    expect(await findDatasetRawDoc(datasetId)).toMatchObject({
      agentModelId: upcoming,
      vlmModelId: defaults.vision,
      vectorModelId: placeholderId,
      modelIssues: [
        { modelId: upcoming, status: 'upcoming_deprecation', slot: 'agent' },
        { modelId: placeholderId, status: 'invalid', slot: 'embedding' }
      ]
    });
    await expect(findAIModelDocById(placeholderId)).resolves.toMatchObject({
      scope: ModelScopeEnum.system,
      type: ModelTypeEnum.embedding,
      isActive: false,
      deleteTime: expect.any(Date)
    });
    expect((await findDatasetDataDocById(existingData._id))?.indexes).toMatchObject(
      oldVectorIndexes
    );
    const invalidLegacy = await findDatasetRawDoc(invalidLegacyId);
    expect(invalidLegacy).toMatchObject({
      vectorModelId: placeholderId,
      modelIssues: [{ modelId: placeholderId, status: 'invalid', slot: 'embedding' }]
    });
    expect(invalidLegacy).not.toHaveProperty('vectorModel');
    await expect(findDatasetRawDoc(validLegacyId)).resolves.toMatchObject({
      vectorModelId: defaults.embedding,
      modelIssues: [{ modelId: defaults.embedding, status: 'disabled', slot: 'embedding' }]
    });
    await expect(
      getTeamModelImpactSummary({ teamId: String(teamId), modelIds: [placeholderId] })
    ).resolves.toMatchObject({
      items: [{ modelId: placeholderId, status: 'disabled', datasetCount: 2 }],
      embeddingDatasetCount: 2
    });
    expect((await findDatasetRawDoc(healthyId))?.modelIssues).toBeUndefined();
    expect((await findDatasetRawDoc(folderId))?.vectorModelId).toBe(ghost);
    expect(
      context.reportProgress.mock.calls
        .map(([progress]) => progress)
        .filter(({ status }) => status === Status.succeeded)
        .map(({ key }) => key)
    ).toEqual(['preflight', 'appVersions', 'datasets', 'appIssues', 'validation']);

    const writeVersion = vi.spyOn(getAppVersionCollection(), 'bulkWrite');
    const writeDataset = vi.spyOn(getDatasetRawCollection(), 'bulkWrite');
    const writeApp = vi.spyOn(connectionMongo.connection.collection('apps'), 'bulkWrite');
    const replay = createContext();
    await cleanupInvalidModelsAndInitIssues(replay.context);
    expect(writeVersion).not.toHaveBeenCalled();
    expect(writeDataset).not.toHaveBeenCalled();
    expect(writeApp).not.toHaveBeenCalled();
  });

  it('stores only model IDs for legacy names and preserves existing IDs in their original BSON types', async () => {
    const { llm, embedding, vision } = await seedDefaults({ vision: true });
    const agentId = await seedModel(ModelTypeEnum.llm, {
      model: 'legacy-text-model',
      isActive: false
    });
    const vlmId = await seedModel(ModelTypeEnum.llm, {
      model: 'legacy-vision-model',
      isUpcomingDeprecation: true,
      config: { vision: true }
    });
    const legacyEmbeddingId = await seedModel(ModelTypeEnum.embedding, {
      model: 'legacy-embedding-model'
    });
    const teamId = new Types.ObjectId();
    const legacyModels = {
      agentModel: 'legacy-text-model',
      vlmModel: 'legacy-vision-model',
      vectorModel: 'legacy-embedding-model'
    };
    const existingIds = {
      agentModelId: new Types.ObjectId(llm),
      vlmModelId: vision,
      vectorModelId: embedding
    };
    const legacyId = await addDataset(teamId, legacyModels);
    const withId = await addDataset(teamId, {
      ...legacyModels,
      ...existingIds
    });

    const { context } = createContext();
    await cleanupInvalidModelsAndInitIssues(context);

    const legacy = await getDatasetRawCollection().findOne({ _id: legacyId });
    expect(legacy).toMatchObject({
      agentModelId: agentId,
      vlmModelId: vlmId,
      vectorModelId: legacyEmbeddingId,
      modelIssues: [
        { modelId: agentId, status: 'disabled', slot: 'agent' },
        { modelId: vlmId, status: 'upcoming_deprecation', slot: 'vlm' }
      ]
    });
    const current = await getDatasetRawCollection().findOne({ _id: withId });
    expect(current).toMatchObject(existingIds);
    expect(current).not.toHaveProperty('modelIssues');
    for (const field of Object.keys(legacyModels)) {
      expect(legacy).not.toHaveProperty(field);
      expect(current).not.toHaveProperty(field);
    }
  });

  it('repairs invalid legacy language references with the dataset defaults and replays safely', async () => {
    const datasetTextLLM = await seedModel(ModelTypeEnum.llm);
    const { llm, embedding, vision } = await seedDefaults({ vision: true, datasetTextLLM });
    const teamId = new Types.ObjectId();
    const deletedName = 'legacy-deleted-text-model';
    await seedModel(ModelTypeEnum.llm, {
      model: deletedName,
      isActive: false,
      deleteTime: new Date()
    });
    await seedModel(ModelTypeEnum.llm, { model: deletedName, teamId });
    const datasetId = await addDataset(teamId, {
      agentModel: deletedName,
      vlmModel: llm,
      vectorModelId: embedding
    });
    const withoutVision = await addDataset(teamId, {
      agentModelId: llm,
      vectorModelId: embedding,
      vlmModel: ''
    });

    await cleanupInvalidModelsAndInitIssues(createContext().context);

    const migrated = await findDatasetRawDoc(datasetId);
    expect(migrated).toMatchObject({
      agentModelId: datasetTextLLM,
      vlmModelId: vision,
      vectorModelId: embedding
    });
    expect(migrated).not.toHaveProperty('agentModel');
    expect(migrated).not.toHaveProperty('vlmModel');
    expect(migrated).not.toHaveProperty('modelIssues');
    const withoutVisionRow = await getDatasetRawCollection().findOne({ _id: withoutVision });
    expect(withoutVisionRow).toMatchObject({ _id: withoutVision });
    expect(withoutVisionRow).not.toHaveProperty('vlmModelId');
    expect(withoutVisionRow).not.toHaveProperty('vlmModel');

    const writeDataset = vi.spyOn(getDatasetRawCollection(), 'bulkWrite');
    await cleanupInvalidModelsAndInitIssues(createContext().context);
    expect(writeDataset).not.toHaveBeenCalled();
  });

  it('keeps the missing vision default failure after validation and repairs the dataset on retry', async () => {
    const { llm, embedding, vision } = await seedDefaults({ vision: true });
    if (!vision) throw new Error('Expected a configured vision default');
    const teamId = new Types.ObjectId();
    const datasetId = await addDataset(teamId, {
      agentModel: llm,
      vlmModel: 'unavailable-vision',
      vectorModelId: embedding,
      vectorModel: 'stale-embedding-name'
    });
    const before = await getDatasetRawCollection().findOne({ _id: datasetId });
    const healthyId = await addDataset(teamId, { agentModel: llm, vectorModelId: embedding });
    const { context, failures } = createContext();
    const setVisionActive = (isActive: boolean) =>
      runModelTransaction({ scope: ModelScopeEnum.system }, (tx) =>
        getAIModelCollection().updateOne(
          { _id: new Types.ObjectId(vision) },
          { $set: { isActive } },
          { session: bridgeDbSessionToClientSession(tx, 'main') }
        )
      );
    context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (key === 'preflight' && status === Status.succeeded) await setVisionActive(false);
    });

    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(
      arabicMessages[
        'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedReferences'
      ]
    );
    expect(await getDatasetRawCollection().findOne({ _id: datasetId })).toEqual(before);
    expect(await findDatasetRawDoc(healthyId)).toMatchObject({ agentModelId: llm });
    expect(failures()).toEqual([
      {
        stageKey: 'datasets',
        data: { target: 'datasets', id: String(datasetId) },
        reason: {
          message: arabicMessages[
            'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.missingDefaultModel'
          ].replace('{{slot}}', 'datasetImageLLM')
        }
      }
    ]);

    context.reportProgress.mockReset();
    await setVisionActive(true);
    await cleanupInvalidModelsAndInitIssues(context);
    const migrated = await findDatasetRawDoc(datasetId);
    expect(migrated).toMatchObject({
      agentModelId: llm,
      vlmModelId: vision,
      vectorModelId: embedding
    });
    expect(migrated).not.toHaveProperty('agentModel');
    expect(migrated).not.toHaveProperty('vlmModel');
    expect(migrated).not.toHaveProperty('vectorModel');
    expect(failures()).toEqual([]);
  });

  it('repairs numeric Agent tool model bindings even when the saved resources omit them', async () => {
    const { llm } = await seedDefaults();
    const getToolDetail = vi
      .spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail')
      .mockResolvedValue(
        SystemToolDetailSchema.parse({
          id: 'systemTool-summary',
          version: '1.0.0',
          status: PluginStatusEnum.Normal,
          source: 'system',
          isToolSet: false,
          avatar: '',
          name: { en: 'Summary Tool' },
          intro: { en: 'Summary tool' },
          author: 'Test',
          tags: [],
          currentCost: 0,
          systemKeyCost: 0,
          hasTokenFee: false,
          hasSystemSecret: false,
          systemSecretStatus: SystemToolSystemSecretStatusEnum.none,
          inputSchema: {
            type: 'object',
            properties: { summaryModel: { type: 'string', format: 'modelId' } }
          }
        })
      );
    const _id = await addVersion({
      resources: [],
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
                  config: { summaryModel: 12345, limit: 10 }
                }
              ]
            }
          ]
        }
      ]
    });
    await cleanupInvalidModelsAndInitIssues(createContext().context);
    expect(getToolDetail).toHaveBeenCalledTimes(1);
    expect(await findOneAppVersionDoc({ _id: _id })).toMatchObject({
      nodes: [{ inputs: [{ value: [{ config: { summaryModel: llm, limit: 10 } }] }] }],
      resources: [{ type: 'model', id: llm }]
    });
  });

  it('resumes after a committed batch loses its checkpoint and does not rewrite it again', async () => {
    const { llm } = await seedDefaults();
    const docs = Array.from({ length: 201 }, () => ({
      _id: new Types.ObjectId(),
      appId: new Types.ObjectId(),
      nodes: [chatNode(modelId())],
      edges: [],
      chatConfig: {},
      resources: []
    }));
    await getAppVersionCollection().insertMany(docs);
    const { context } = createContext();
    const save = context.saveCheckpoint.getMockImplementation();
    if (!save) throw new Error('Expected checkpoint storage');
    context.saveCheckpoint
      .mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error('checkpoint write failed'));
    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(
      'checkpoint write failed'
    );
    expect(await countAppVersionDocs({ 'resources.id': llm })).toBe(201);
    expect(context.reportFailedRecords.mock.invocationCallOrder[0]).toBeLessThan(
      context.saveCheckpoint.mock.invocationCallOrder[0]
    );

    const writeVersion = vi.spyOn(getAppVersionCollection(), 'bulkWrite');
    context.reportProgress.mockClear();
    await expect(cleanupInvalidModelsAndInitIssues(context)).resolves.toEqual({
      versions: 201,
      datasets: 0,
      apps: 0
    });
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'appVersions',
      status: Status.running,
      current: 200
    });
    expect(writeVersion).not.toHaveBeenCalled();
  });

  it('repairs validation failures beyond the saved write cursors on retry', async () => {
    const { llm } = await seedDefaults();
    const teamId = new Types.ObjectId();
    const datasetId = await addDataset(teamId, { agentModelId: llm });
    const appId = new Types.ObjectId();
    const versionId = await addVersion({
      appId,
      nodes: [chatNode(llm)],
      resources: [{ type: 'model', id: llm }]
    });
    await connectionMongo.connection.collection('apps').insertOne({
      _id: appId,
      teamId,
      publishedVersionId: versionId,
      type: AppTypeEnum.workflow
    });
    const gone = modelId();
    const state = createContext();
    let injected = false;
    state.context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (injected || key !== 'validation' || status !== Status.running) return;
      injected = true;
      await getDatasetRawCollection().updateOne(
        { _id: datasetId },
        { $unset: { agentModelId: '' }, $set: { agentModel: 'late-legacy-model' } }
      );
      await getAppVersionCollection().updateOne(
        { _id: versionId },
        { $set: { resources: [{ type: 'model', id: gone }] } }
      );
    });

    const message =
      arabicMessages[
        'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedReferences'
      ];
    const reason = {
      message:
        arabicMessages[
          'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unknownModelReference'
        ]
    };
    await expect(cleanupInvalidModelsAndInitIssues(state.context)).rejects.toThrow(message);
    expect(state.failures()).toEqual([
      { stageKey: 'validation', data: { target: 'datasets', id: String(datasetId) }, reason },
      {
        stageKey: 'validation',
        data: { target: 'appVersions', id: String(versionId), appId: String(appId) },
        reason
      }
    ]);
    await expect(cleanupInvalidModelsAndInitIssues(state.context)).resolves.toEqual({
      versions: 1,
      datasets: 1,
      apps: 1
    });
    expect(state.failures()).toEqual([]);
    expect(await findDatasetRawDoc(datasetId)).toMatchObject({ agentModelId: llm });
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      resources: [{ type: 'model', id: llm }]
    });
  });

  it('replays a repaired published version until its app model issues have been written', async () => {
    const { llm } = await seedDefaults();
    const disabled = await seedModel(ModelTypeEnum.llm, { isActive: false });
    const appId = new Types.ObjectId();
    const versionId = await addVersion({ appId, isPublish: true, nodes: null });
    await connectionMongo.connection.collection('apps').insertOne({
      _id: appId,
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      publishedVersionId: versionId,
      type: AppTypeEnum.workflow
    });
    const { context, failures } = createContext();
    const expectedFailure = {
      stageKey: 'appVersions',
      data: { target: 'appVersions', id: String(versionId), appId: String(appId) },
      reason: {
        message:
          arabicMessages[
            'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.workflowNormalizationFailed'
          ]
      }
    };
    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(
      arabicMessages[
        'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedReferences'
      ]
    );
    expect(failures()).toEqual([expectedFailure]);

    await getAppVersionCollection().updateOne(
      { _id: versionId },
      {
        $set: { nodes: [chatNode(disabled), { ...chatNode(modelId()), nodeId: 'missing-model' }] }
      }
    );
    // 模拟重试已提交版本修复，但尚未写回应用标记时中断。
    vi.spyOn(connectionMongo.connection.collection('apps'), 'bulkWrite').mockRejectedValueOnce(
      new Error('app issue write interrupted')
    );
    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(
      'app issue write interrupted'
    );
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      resources: expect.arrayContaining([
        { type: 'model', id: disabled },
        { type: 'model', id: llm }
      ])
    });
    expect(failures()).toEqual([expectedFailure]);

    await cleanupInvalidModelsAndInitIssues(context);
    expect(
      await connectionMongo.connection.collection('apps').findOne({ _id: appId })
    ).toMatchObject({
      modelIssues: [{ modelId: disabled, status: 'disabled' }]
    });
    expect(failures()).toEqual([]);
  });

  it('retries a knowledge base update against its newest model after a real Mongo write conflict', async () => {
    await seedDefaults();
    const teamId = new Types.ObjectId();
    const replacement = await seedModel(ModelTypeEnum.llm, { teamId, isActive: false });
    const datasetId = await addDataset(teamId, { agentModelId: modelId() });
    const write = getDatasetRawCollection().bulkWrite.bind(getDatasetRawCollection());
    vi.spyOn(getDatasetRawCollection(), 'bulkWrite').mockImplementationOnce(
      async (operations, options) => {
        await getDatasetRawCollection().updateOne(
          { _id: datasetId },
          { $set: { agentModelId: replacement } }
        );
        return write(operations, options);
      }
    );
    await cleanupInvalidModelsAndInitIssues(createContext().context);
    expect(await findDatasetRawDoc(datasetId)).toMatchObject({
      agentModelId: replacement,
      modelIssues: [{ modelId: replacement, status: 'disabled', slot: 'agent' }]
    });
  });

  it('preserves a valid system embedding model added and selected after preflight', async () => {
    const { embedding } = await seedDefaults();
    const datasetId = await addDataset(new Types.ObjectId(), { vectorModelId: embedding });
    const { context } = createContext();
    const replacement = new Types.ObjectId();

    context.reportProgress.mockImplementation(async ({ key, status }) => {
      if (key !== 'preflight' || status !== Status.succeeded) return;
      await runModelTransaction({ scope: ModelScopeEnum.system }, (tx) =>
        seedModel(ModelTypeEnum.embedding, {
          _id: replacement,
          session: bridgeDbSessionToClientSession(tx, 'main')
        })
      );
      await getDatasetRawCollection().updateOne(
        { _id: datasetId },
        { $set: { vectorModelId: replacement } }
      );
    });

    await cleanupInvalidModelsAndInitIssues(context);
    const dataset = await findDatasetRawDoc(datasetId);
    expect(dataset?.vectorModelId).toBe(String(replacement));
    expect(dataset?.modelIssues).toBeUndefined();
  });

  it('recomputes a pending batch if its catalog changed and the resource row stayed the same', async () => {
    await loadModelMigrationErrorTranslations();
    await seedDefaults();
    const embeddingId = new Types.ObjectId();
    const datasetId = await addDataset(new Types.ObjectId(), { vectorModelId: embeddingId });
    const { context } = createContext();
    context.assertActive.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      // 写事务开始前补齐模型，知识库投影未变化，只有目录修订号能使这批重算。
      await runModelTransaction({ scope: ModelScopeEnum.system }, (tx) =>
        seedModel(ModelTypeEnum.embedding, {
          _id: embeddingId,
          session: bridgeDbSessionToClientSession(tx, 'main')
        })
      );
    });

    const writeBatch = createBatchWriter({
      assertActive: context.assertActive,
      signal: context.signal
    });
    await expect(writeBatch('datasets', [String(datasetId)])).resolves.toEqual([]);
    const dataset = await findDatasetRawDoc(datasetId);
    expect(dataset?.vectorModelId).toBe(String(embeddingId));
    expect(dataset?.modelIssues).toBeUndefined();
  });

  it('skips and reports unverified Agent debug tool versions instead of dropping debug tool resources during migration', async () => {
    const { llm } = await seedDefaults();
    const invalidModelId = modelId();
    const getDetailSpy = vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail');
    const originalNodes: StoreNodeItemType[] = [
      chatNode(invalidModelId),
      {
        nodeId: 'agent-debug',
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
                source: 'debug:tmbId:tmb-owner',
                inputs: [{ key: 'summaryModel', mode: 'manual' }],
                config: { summaryModel: llm }
              }
            ]
          }
        ]
      }
    ];
    const originalResources = [
      { type: 'model' as const, id: invalidModelId },
      { type: 'model' as const, id: llm }
    ];
    const appId = new Types.ObjectId();
    const versionId = await addVersion({
      appId,
      isPublish: true,
      nodes: originalNodes,
      resources: originalResources
    });
    const { context, failures } = createContext();

    await expect(cleanupInvalidModelsAndInitIssues(context)).rejects.toThrow(
      arabicMessages[
        'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedReferences'
      ]
    );
    expect(getDetailSpy).not.toHaveBeenCalled();
    expect(failures()).toEqual([
      {
        stageKey: 'appVersions',
        data: { target: 'appVersions', id: String(versionId), appId: String(appId) },
        reason: {
          message:
            arabicMessages[
              'migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedToolModelSlots'
            ]
        }
      }
    ]);
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      nodes: originalNodes,
      resources: originalResources
    });
  });

  it('completes preflight and migration when legacy system defaultModelIds has null optional slots', async () => {
    const { llm } = await seedDefaults({
      extraDefaults: { chatTitleLLM: null }
    });
    const appId = new Types.ObjectId();
    const versionId = await addVersion({
      appId,
      isPublish: true,
      nodes: [chatNode(llm)],
      resources: [{ type: 'model', id: llm }]
    });
    const { context, failures } = createContext();

    await expect(cleanupInvalidModelsAndInitIssues(context)).resolves.toEqual({
      apps: 0,
      datasets: 0,
      versions: 1
    });
    expect(failures()).toEqual([]);
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      nodes: [chatNode(llm)]
    });
  });

  it('completes cleanly on healthy drafts with an Agent debug tool across initial run and rerun', async () => {
    const { llm } = await seedDefaults();
    const getDetailSpy = vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail');
    const originalNodes: StoreNodeItemType[] = [
      chatNode(llm),
      {
        nodeId: 'agent-debug-healthy',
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
                id: 'systemTool-weather',
                source: 'debug:tmbId:tmb-owner',
                inputs: [{ key: 'city', mode: 'manual' }],
                config: { city: 'Shanghai', limit: 10 }
              }
            ]
          }
        ]
      }
    ];
    const originalResources = [{ type: 'model' as const, id: llm }];
    const appId = new Types.ObjectId();
    const versionId = await addVersion({
      appId,
      isPublish: false,
      nodes: originalNodes,
      resources: originalResources
    });
    const { context, failures } = createContext();

    await expect(cleanupInvalidModelsAndInitIssues(context)).resolves.toEqual({
      apps: 0,
      datasets: 0,
      versions: 1
    });
    expect(failures()).toEqual([]);

    const rerun = createContext();
    await expect(cleanupInvalidModelsAndInitIssues(rerun.context)).resolves.toEqual({
      apps: 0,
      datasets: 0,
      versions: 1
    });
    expect(rerun.failures()).toEqual([]);
    expect(getDetailSpy).not.toHaveBeenCalled();
    expect(await findOneAppVersionDoc({ _id: versionId })).toMatchObject({
      nodes: originalNodes,
      resources: originalResources
    });
  });

  it('preserves valid audio/video dataset model bindings via real projection and clears invalid ones', async () => {
    const { llm, embedding } = await seedDefaults();
    const audioModelId = await seedModel(ModelTypeEnum.llm, {
      config: { audio: true, video: false }
    });
    const videoModelId = await seedModel(ModelTypeEnum.llm, {
      config: { audio: false, video: true }
    });
    const textOnlyModelId = await seedModel(ModelTypeEnum.llm, {
      config: { audio: false, video: false }
    });
    const teamId = new Types.ObjectId();
    const tmbId = new Types.ObjectId();

    const validDatasetId = new Types.ObjectId();
    const invalidDatasetId = new Types.ObjectId();
    await getDatasetRawCollection().insertMany([
      {
        _id: validDatasetId,
        teamId,
        tmbId,
        name: 'valid-media-kb',
        avatar: 'dataset.svg',
        type: DatasetTypeEnum.dataset,
        agentModelId: llm,
        vectorModelId: embedding,
        audioModelId,
        videoModelId
      },
      {
        _id: invalidDatasetId,
        teamId,
        tmbId,
        name: 'invalid-media-kb',
        avatar: 'dataset.svg',
        type: DatasetTypeEnum.dataset,
        agentModelId: llm,
        vectorModelId: embedding,
        audioModelId: modelId(),
        videoModelId: textOnlyModelId
      }
    ]);

    const { context, failures } = createContext();
    await expect(cleanupInvalidModelsAndInitIssues(context)).resolves.toEqual({
      apps: 0,
      datasets: 2,
      versions: 0
    });
    expect(failures()).toEqual([]);

    const validDoc = await findDatasetRawDoc(String(validDatasetId));
    expect(validDoc?.audioModelId).toBe(audioModelId);
    expect(validDoc?.videoModelId).toBe(videoModelId);
    expect(validDoc?.modelIssues).toBeUndefined();

    const invalidDoc = await findDatasetRawDoc(String(invalidDatasetId));
    expect(invalidDoc?.audioModelId).toBeUndefined();
    expect(invalidDoc?.videoModelId).toBeUndefined();
    expect(invalidDoc?.modelIssues).toBeUndefined();
  });
});
