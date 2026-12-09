import {
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';

import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getSupportedReasoningEfforts } from '@fastgpt/global/core/ai/llm/utils';
import {
  UpdateSystemModelsWithJsonBodySchema,
  type CreateModelBody
} from '@fastgpt/global/openapi/core/ai/model/api';
import {
  bridgeDbSessionToClientSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const external = vi.hoisted(() => ({
  listModels: vi.fn()
}));
vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: { listModels: external.listModels }
}));
vi.mock('@fastgpt/service/core/ai/model/provider/controller', () => ({
  getModelProviderMetadata: () => ({ providers: [], aiproxyChannels: [] }),
  preloadModelProviders: vi.fn().mockResolvedValue(undefined),
  getModelProvider: (provider: string) => ({ id: provider, name: provider, avatar: '', order: 0 })
}));
vi.mock('@fastgpt/service/core/ai/model/channel/binding', () => ({
  updateModelChannelBindings: vi.fn().mockResolvedValue(undefined),
  syncModelNameInChannels: vi.fn().mockResolvedValue(undefined),
  removeModelsFromChannels: vi.fn().mockResolvedValue(undefined)
}));

import type { AIModelRepository } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import * as catalogEntity from '@fastgpt/service/core/ai/model/catalog/entity';
import {
  loadInstalledModels,
  refreshModelHandle
} from '@fastgpt/service/core/ai/model/catalog/service';
import { updateSystemDefaultModels } from '@fastgpt/service/core/ai/model/default/service';
import { importSystemModels } from '@fastgpt/service/core/ai/model/import';
import { removeModelsFromChannels } from '@fastgpt/service/core/ai/model/channel/binding';
import {
  createModel as createSystemModel,
  createModelsFromTemplates as createSystemModelsFromTemplates,
  deleteModels as deleteSystemModels,
  updateModel as updateSystemModel,
  updateModelStatus
} from '@fastgpt/service/core/ai/model/service';
import { modelStatusProbeRecordService } from '@fastgpt/service/core/ai/modelStatus/recordService';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  clearAIModelCollections,
  countAIModelDocs,
  findAIModelCatalogDocs,
  findAIModelDocById,
  findAIModelDocs,
  findOneAIModelCatalogDoc,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import {
  clearResourcePermissionCollection,
  countResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';

const resourcePermissionRepoOverrides = vi.hoisted(
  (): Partial<ResourcePermissionRepository> => ({})
);
const aiModelRepoOverrides = vi.hoisted((): Partial<AIModelRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withPermissionOverrides = createDalRepoContainerMock({
    actual,
    tokenName: 'ResourcePermissionRepository',
    overrides: resourcePermissionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withPermissionOverrides,
    tokenName: 'AIModelRepository',
    overrides: aiModelRepoOverrides
  });
});

/** 通过接口真实 schema 的推导类型构造完整草稿。 */
const createDraft = (model: string) =>
  ({
    model,
    type: ModelTypeEnum.llm,
    provider: 'OpenAI',
    name: model,
    scope: ModelScopeEnum.system,
    isActive: true,
    config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000 }
  }) satisfies CreateModelBody['modelData'];

describe('system model management integration: MongoDB transactions and runtime catalog', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { mongoSessionRun: actualMongoSessionRun } = await vi.importActual<
      typeof import('@fastgpt/service/common/mongo/sessionRun')
    >('@fastgpt/service/common/mongo/sessionRun');
    // setup 已载入无事务 mock；保留同一个 mock 函数引用，只替换为真实事务实现。
    vi.mocked(mongoSessionRun).mockImplementation(actualMongoSessionRun);
    external.listModels.mockReset().mockResolvedValue([]);
    await Promise.all([
      clearAIModelCollections(),
      connectionMongo.connection.collection('model_status_probe_records').deleteMany({}),
      clearResourcePermissionCollection()
    ]);
    publishSystemModelHandle(undefined);
    await loadInstalledModels();
  });

  afterEach(() => {
    resetDalRepoOverrides(resourcePermissionRepoOverrides);
    resetDalRepoOverrides(aiModelRepoOverrides);
    vi.restoreAllMocks();
  });

  it('creates a model and publishes the committed catalog revision', async () => {
    const { modelId } = await createSystemModel({
      modelData: createDraft('integration-new')
    });

    expect(await findAIModelDocById(modelId)).toMatchObject({
      model: 'integration-new',
      isActive: true
    });
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([
      { modelId, model: 'integration-new' }
    ]);
  });

  it('rejects duplicate creation', async () => {
    await createSystemModel({ modelData: createDraft('duplicate') });

    await expect(createSystemModel({ modelData: createDraft('duplicate') })).rejects.toThrow(
      ModelErrEnum.alreadyExists
    );

    expect(await countAIModelDocs({ model: 'duplicate' })).toBe(1);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
  });

  it('rolls back model, probe, and permission deletion when a transactional write fails', async () => {
    const { modelId } = await createSystemModel({
      modelData: createDraft('rollback-delete')
    });
    await modelStatusProbeRecordService.createRecord({
      data: {
        modelId,
        name: 'rollback-delete',
        model: 'rollback-delete',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'green',
        attempts: 1,
        startedAt: new Date(),
        requestStartedAt: new Date(),
        requestEndedAt: new Date()
      }
    });
    // 在事务内模型删除之后注入下一条数据库操作失败，验证真实 MongoDB 回滚。
    resourcePermissionRepoOverrides.deleteByResourceIdsAcrossTeams = vi
      .fn()
      .mockRejectedValueOnce(new Error('Injected permission delete failure'));

    await expect(deleteSystemModels({ modelIds: [modelId] })).rejects.toThrow(
      'Injected permission delete failure'
    );

    expect(await findAIModelDocById(modelId)).not.toBeNull();
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId })
    ).toBe(1);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(removeModelsFromChannels).not.toHaveBeenCalled();
  });

  it('rolls back bridged modelStatusProbeRecordService deletions when transaction aborts after deleteModelRecords', async () => {
    const { modelId } = await createSystemModel({
      modelData: createDraft('rollback-probe-after-delete')
    });
    await modelStatusProbeRecordService.createRecord({
      data: {
        modelId,
        name: 'rollback-probe-after-delete',
        model: 'rollback-probe-after-delete',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'green',
        attempts: 1,
        startedAt: new Date(),
        requestStartedAt: new Date(),
        requestEndedAt: new Date()
      }
    });

    // deleteModelRecords 先完成模型/权限/探测记录删除，随后 bulkSyncSystemModels 失败触发事务回滚。
    aiModelRepoOverrides.bulkSyncSystemModels = vi.fn().mockImplementationOnce(async ({ tx }) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      const probeCountInTx = await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId }, { session });
      expect(probeCountInTx).toBe(0);
      throw new Error('Injected bulkWrite failure after deleteModelRecords');
    });

    await expect(
      importSystemModels({
        config: [createDraft('replacement-fails')]
      })
    ).rejects.toThrow('Injected bulkWrite failure after deleteModelRecords');

    expect(await findAIModelDocById(modelId)).not.toBeNull();
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId })
    ).toBe(1);
  });

  it('returns committed creation after reload failure and repairs the snapshot at the next read barrier', async () => {
    const failure = vi
      .spyOn(catalogEntity, 'readModelCatalogSnapshot')
      .mockRejectedValueOnce(new Error('Injected snapshot read failure'));

    const { modelId } = await createSystemModel({
      modelData: createDraft('reload-repair')
    });

    expect(await findAIModelDocById(modelId)).not.toBeNull();
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
    expect(getCachedSystemModelHandle()?.revision).toBe(0);
    failure.mockRestore();
    await refreshModelHandle();
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([
      { modelId, model: 'reload-repair' }
    ]);
  });

  it('rejects the entire template batch when one template disappears', async () => {
    external.listModels.mockResolvedValue([createDraft('available')]);
    await expect(
      createSystemModelsFromTemplates({
        templates: [
          { type: ModelTypeEnum.llm, model: 'available' },
          { type: ModelTypeEnum.llm, model: 'removed' }
        ]
      })
    ).rejects.toThrow('no longer exists');
    expect(await countAIModelDocs()).toBe(0);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(0);
  });

  it('uses the latest template parameters, skips installed names and leaves instances unchanged later', async () => {
    const installed = await createSystemModel({
      modelData: createDraft('installed')
    });
    external.listModels.mockResolvedValue([
      { ...createDraft('installed'), type: ModelTypeEnum.stt, config: {} },
      {
        ...createDraft('fresh'),
        name: 'Latest template',
        config: { maxContext: 64000, maxResponse: 8000, quoteMaxToken: 32000 }
      }
    ]);
    const result = await createSystemModelsFromTemplates({
      templates: [
        { type: ModelTypeEnum.stt, model: 'installed' },
        { type: ModelTypeEnum.llm, model: 'fresh' }
      ]
    });
    expect(result.models).toHaveLength(1);
    expect(await findAIModelDocById(installed.modelId)).toMatchObject({
      type: 'llm',
      name: 'installed'
    });
    expect(await findAIModelDocById(result.models[0].modelId)).toMatchObject({
      name: 'Latest template',
      isActive: false,
      config: { maxContext: 64000 }
    });
    external.listModels.mockResolvedValue([]);
    await loadInstalledModels();
    expect(getCachedSystemModelHandle()?.getAllModels()).toHaveLength(2);
    expect(external.listModels).toHaveBeenCalledTimes(1);
  });

  it('rolls back a partially matched status update without advancing revision or snapshot', async () => {
    const { modelId } = await createSystemModel({
      modelData: createDraft('status')
    });
    const missingId = new connectionMongo.Types.ObjectId().toString();
    await expect(
      updateModelStatus({ modelIds: [modelId, missingId], isActive: false })
    ).rejects.toBeDefined();
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    await updateModelStatus({ modelIds: [modelId], isActive: false });
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: false });
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(2);
  });

  it('preserves configured defaults when creating another model and rolls back invalid default changes', async () => {
    const { modelId } = await createSystemModel({
      modelData: createDraft('default')
    });
    await updateSystemDefaultModels({ llm: modelId, chatTitleLLM: modelId });
    const defaultsBefore = await findAIModelCatalogDocs({}, { defaultModelIds: 1 });
    const second = await createSystemModel({ modelData: createDraft('second') });
    expect(second.modelId).not.toBe(modelId);
    expect(await findAIModelCatalogDocs({}, { defaultModelIds: 1 })).toEqual(defaultsBefore);
    const revision = await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system });
    await expect(
      updateSystemDefaultModels({ llm: second.modelId, datasetImageLLM: modelId })
    ).rejects.toBeDefined();
    expect(await findAIModelCatalogDocs({}, { defaultModelIds: 1 })).toEqual(defaultsBefore);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(
      revision
    );
    await updateSystemDefaultModels({});
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(
      revision + 1
    );
  });

  it('rejects immutable type changes and cleans resources on empty replacement', async () => {
    const { modelId } = await createSystemModel({ modelData: createDraft('json-original') });
    const before = await findAIModelDocs({});
    await expect(
      importSystemModels({
        config: [{ ...createDraft('type-change'), modelId, type: ModelTypeEnum.stt, config: {} }]
      })
    ).rejects.toThrow('Model type cannot be changed');
    expect(await findAIModelDocs({})).toEqual(before);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
    await importSystemModels({
      config: [{ ...createDraft('imported-name'), modelId, name: 'Imported' }]
    });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      model: 'imported-name',
      type: 'llm',
      name: 'Imported'
    });
    await connectionMongo.connection.collection('resource_permissions').insertOne({
      resourceType: PerResourceTypeEnum.model,
      resourceId: new connectionMongo.Types.ObjectId(modelId)
    });
    await modelStatusProbeRecordService.createRecord({
      data: {
        modelId,
        name: 'json-original',
        model: 'json-original',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'green',
        attempts: 1,
        startedAt: new Date(),
        requestStartedAt: new Date(),
        requestEndedAt: new Date()
      }
    });
    await importSystemModels({ config: [] });
    expect(await findAIModelDocById(modelId)).toBeNull();
    expect(await countAIModelDocs()).toBe(0);
    expect(
      await connectionMongo.connection.collection('model_status_probe_records').countDocuments({})
    ).toBe(0);
    expect(await countResourcePermissionDocs()).toBe(0);
  });

  it('rolls back MongoDB when model insert fails and succeeds on retry', async () => {
    const beforeDefaults = await findOneAIModelCatalogDoc();
    aiModelRepoOverrides.create = vi
      .fn()
      .mockRejectedValueOnce(new Error('Injected model insert failure'));
    const input = { modelData: createDraft('retry-after-db-failure') };

    await expect(createSystemModel(input)).rejects.toThrow('Injected model insert failure');
    resetDalRepoOverrides(aiModelRepoOverrides);

    expect(await countAIModelDocs()).toBe(0);
    expect(await findOneAIModelCatalogDoc()).toEqual(beforeDefaults);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(0);
    expect(getCachedSystemModelHandle()?.getAllModels()).toEqual([]);

    await createSystemModel(input);

    expect(await countAIModelDocs()).toBe(1);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
  });

  it('rejects concurrent duplicate creation through the real unique index with one committed revision', async () => {
    const results = await Promise.allSettled([
      createSystemModel({ modelData: createDraft('concurrent') }),
      createSystemModel({ modelData: createDraft('concurrent') })
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(await countAIModelDocs({ model: 'concurrent' })).toBe(1);
    expect(await catalogEntity.readModelCatalogRevision({ scope: ModelScopeEnum.system })).toBe(1);
  });

  it('persists, updates, imports, and read-normalizes LLM reasoningEffortList across catalog lifecycle', async () => {
    // 1. 插件模板批量创建（含未来未识别等级时，读取边界降级过滤而不阻断）
    external.listModels.mockResolvedValue([
      {
        ...createDraft('template-reasoning'),
        reasoning: true,
        reasoningEffort: true,
        reasoningEffortList: ['high', 'future_level', 'none']
      }
    ]);
    const createdFromTemplate = await createSystemModelsFromTemplates({
      templates: [{ type: ModelTypeEnum.llm, model: 'template-reasoning' }]
    });
    const templateModelId = createdFromTemplate.models[0].modelId;

    expect(await findAIModelDocById(templateModelId)).toMatchObject({
      config: {
        reasoning: true,
        reasoningEffort: true,
        reasoningEffortList: ['none', 'high']
      }
    });
    const cachedTemplateModel = getCachedSystemModelHandle()?.findModelData(
      { model: 'template-reasoning' },
      { type: ModelTypeEnum.llm }
    );
    expect(cachedTemplateModel?.config.reasoningEffortList).toEqual(['none', 'high']);

    // 2. 更新模型思考等级配置，并验证关闭思考等级时清空列表
    await updateSystemModel({
      modelId: templateModelId,
      modelData: {
        ...createDraft('template-reasoning'),
        config: {
          maxContext: 32000,
          maxResponse: 16000,
          quoteMaxToken: 24000,
          reasoning: true,
          reasoningEffort: true,
          reasoningEffortList: ['low', 'medium', 'high']
        }
      }
    });
    expect(
      getCachedSystemModelHandle()?.findModelData(
        { model: 'template-reasoning' },
        { type: ModelTypeEnum.llm }
      )?.config.reasoningEffortList
    ).toEqual(['low', 'medium', 'high']);

    await updateSystemModel({
      modelId: templateModelId,
      modelData: {
        ...createDraft('template-reasoning'),
        config: {
          maxContext: 32000,
          maxResponse: 16000,
          quoteMaxToken: 24000,
          reasoning: true,
          reasoningEffort: false,
          reasoningEffortList: ['high']
        }
      }
    });
    expect(
      getCachedSystemModelHandle()?.findModelData(
        { model: 'template-reasoning' },
        { type: ModelTypeEnum.llm }
      )?.config.reasoningEffortList
    ).toBeUndefined();
    expect(
      (await findAIModelDocById(templateModelId))?.config?.reasoningEffortList
    ).toBeUndefined();

    // 3. JSON 导入保留合法等级，且导入 Schema 严格拒绝非法思考等级（共用真实序列化请求体与 modelId）
    const buildJsonImportPayload = (reasoningEffortList: unknown[]) => ({
      config: JSON.stringify([
        {
          ...createDraft('imported-reasoning'),
          modelId: templateModelId,
          config: {
            maxContext: 32000,
            maxResponse: 16000,
            quoteMaxToken: 24000,
            reasoning: true,
            reasoningEffort: true,
            reasoningEffortList
          }
        }
      ])
    });

    const invalidImportParse = UpdateSystemModelsWithJsonBodySchema.safeParse(
      buildJsonImportPayload(['invalid_level'])
    );
    expect(invalidImportParse.success).toBe(false);
    if (!invalidImportParse.success) {
      expect(
        invalidImportParse.error.issues.some(
          (issue) => issue.path.join('.') === 'config.0.config.reasoningEffortList.0'
        )
      ).toBe(true);
    }

    const validImportParse = UpdateSystemModelsWithJsonBodySchema.safeParse(
      buildJsonImportPayload(['high', 'minimal', 'high'])
    );
    expect(validImportParse.success).toBe(true);
    if (!validImportParse.success) throw validImportParse.error;

    await importSystemModels({ config: validImportParse.data.config });
    expect(
      getCachedSystemModelHandle()?.findModelData(
        { model: 'imported-reasoning' },
        { type: ModelTypeEnum.llm }
      )?.config.reasoningEffortList
    ).toEqual(['minimal', 'high']);
    expect((await findAIModelDocById(templateModelId))?.config?.reasoningEffortList).toEqual([
      'minimal',
      'high'
    ]);

    // 4. 数据库中同时存在历史缺省、null 列表与含未知未来枚举记录时，loadInstalledModels 均能正常加载
    await Promise.all([
      insertAIModelRawDoc({
        ...createDraft('legacy-reasoning'),
        config: {
          maxContext: 32000,
          maxResponse: 16000,
          quoteMaxToken: 24000,
          reasoning: true,
          reasoningEffort: true
        }
      }),
      insertAIModelRawDoc({
        ...createDraft('null-list-reasoning'),
        config: {
          maxContext: 32000,
          maxResponse: 16000,
          quoteMaxToken: 24000,
          reasoning: true,
          reasoningEffort: true,
          reasoningEffortList: null
        }
      }),
      insertAIModelRawDoc({
        ...createDraft('future-db-reasoning'),
        config: {
          maxContext: 32000,
          maxResponse: 16000,
          quoteMaxToken: 24000,
          reasoning: true,
          reasoningEffort: true,
          reasoningEffortList: ['xhigh', 'unknown_v2', 'low']
        }
      })
    ]);
    await loadInstalledModels();

    for (const modelName of ['legacy-reasoning', 'null-list-reasoning']) {
      const loadedModel = getCachedSystemModelHandle()?.findModelData(
        { model: modelName },
        { type: ModelTypeEnum.llm }
      );
      expect(loadedModel?.config.reasoningEffortList).toEqual([
        'none',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh'
      ]);
      expect(getSupportedReasoningEfforts(loadedModel)).toEqual([
        'none',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh'
      ]);
    }

    const futureModel = getCachedSystemModelHandle()?.findModelData(
      { model: 'future-db-reasoning' },
      { type: ModelTypeEnum.llm }
    );
    expect(futureModel?.config.reasoningEffortList).toEqual(['low', 'xhigh']);
  });
});
