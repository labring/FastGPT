import { LeaseCache } from '@fastgpt/dal/redis/caches';
import { modelDeprecationMQService } from '@fastgpt/dal/redis/bullmq/services/modelDeprecation';
import { modelIssueScanMQService } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import {
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';

import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getDeprecationDayStart,
  MODEL_DEPRECATION_DAY_MS
} from '@fastgpt/global/core/ai/model/deprecation';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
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
  appendModelsToChannels: vi.fn().mockResolvedValue({ addedModelsByChannel: [], failures: [] }),
  syncModelNameInChannels: vi.fn().mockResolvedValue(undefined),
  removeModelsFromChannels: vi.fn().mockResolvedValue(undefined)
}));

import { injectRepo } from '@fastgpt/dal/db/container';
import type { AIModelRepository } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { ResourcePermissionRepository } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as catalogEntity from '@fastgpt/service/core/ai/model/catalog/entity';
import {
  loadInstalledModels,
  refreshModelHandle
} from '@fastgpt/service/core/ai/model/catalog/service';
import { updateSystemDefaultModels } from '@fastgpt/service/core/ai/model/default/service';
import { importSystemModels } from '@fastgpt/service/core/ai/model/import';
import { recoverModelIssueScans } from '@fastgpt/service/core/ai/model/issueScan';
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
  findOneAIModelDoc,
  getAIModelCollection,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import {
  clearResourcePermissionCollection,
  countResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';

vi.unmock('@fastgpt/service/support/user/audit/util');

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

const readSystemCatalogRevision = () =>
  injectRepo(AIModelCatalogRepoToken).readRevision({ scope: { scope: ModelScopeEnum.system } });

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
    expect(await readSystemCatalogRevision()).toBe(1);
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
    expect(await readSystemCatalogRevision()).toBe(1);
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
        status: ModelStatusProbeStatusEnum.green,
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

    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    expect((await findAIModelDocById(modelId))?.deleteTime ?? null).toBeNull();
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId })
    ).toBe(1);
    expect(await readSystemCatalogRevision()).toBe(1);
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
        status: ModelStatusProbeStatusEnum.green,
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
        config: [{ ...createDraft('replacement-fails'), modelId: 'source-replacement-fails' }]
      })
    ).rejects.toThrow('Injected bulkWrite failure after deleteModelRecords');

    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    expect((await findAIModelDocById(modelId))?.deleteTime ?? null).toBeNull();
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

    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    expect((await findAIModelDocById(modelId))?.deleteTime ?? null).toBeNull();
    expect(await readSystemCatalogRevision()).toBe(1);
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
    expect(await readSystemCatalogRevision()).toBe(0);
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
    expect(await readSystemCatalogRevision()).toBe(1);
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    await updateModelStatus({ modelIds: [modelId], isActive: false });
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: false });
    expect(await readSystemCatalogRevision()).toBe(2);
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
    const revision = await readSystemCatalogRevision();
    await expect(
      updateSystemDefaultModels({ llm: second.modelId, datasetImageLLM: modelId })
    ).rejects.toBeDefined();
    expect(await findAIModelCatalogDocs({}, { defaultModelIds: 1 })).toEqual(defaultsBefore);
    expect(await readSystemCatalogRevision()).toBe(revision);
    await updateSystemDefaultModels({});
    expect(await readSystemCatalogRevision()).toBe(revision + 1);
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
    expect(await readSystemCatalogRevision()).toBe(1);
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
        status: ModelStatusProbeStatusEnum.green,
        attempts: 1,
        startedAt: new Date(),
        requestStartedAt: new Date(),
        requestEndedAt: new Date()
      }
    });
    await importSystemModels({ config: [] });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      model: 'imported-name',
      deleteTime: expect.any(Date),
      isActive: false,
      isUpcomingDeprecation: false
    });
    expect(await countAIModelDocs({ deleteTime: null })).toBe(0);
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
    expect(await readSystemCatalogRevision()).toBe(0);
    expect(getCachedSystemModelHandle()?.getAllModels()).toEqual([]);

    await createSystemModel(input);

    expect(await countAIModelDocs()).toBe(1);
    expect(await readSystemCatalogRevision()).toBe(1);
  });

  it('rejects concurrent duplicate creation through the real unique index with one committed revision', async () => {
    const results = await Promise.allSettled([
      createSystemModel({ modelData: createDraft('concurrent') }),
      createSystemModel({ modelData: createDraft('concurrent') })
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(await countAIModelDocs({ model: 'concurrent' })).toBe(1);
    expect(await readSystemCatalogRevision()).toBe(1);
  });

  it('saves a display-name edit without touching the scan queue', async () => {
    const draft = createDraft('rename-during-redis-outage');
    const { modelId } = await createSystemModel({ modelData: draft });
    const getQueue = vi.spyOn(modelIssueScanMQService, 'getQueue').mockImplementation(() => {
      throw new Error('Redis unavailable');
    });
    const getLease = vi
      .spyOn(LeaseCache.prototype, 'withConcurrency')
      .mockRejectedValue(new Error('Scan lease unavailable'));

    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };
    await updateSystemModel({ modelId, modelData: { ...draft, name: 'New display name' }, audit });

    expect(getLease).not.toHaveBeenCalled();
    expect(getQueue).not.toHaveBeenCalled();
    expect(await findAIModelDocById(modelId)).toMatchObject({ name: 'New display name' });
    await expect(
      findTeamAuditDocs({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL
      })
    ).resolves.toMatchObject([{ resources: [{ id: modelId, name: 'New display name' }] }]);
  });

  it('rejects a soft-deleted default even if its stored status is active', async () => {
    const { modelId } = await createSystemModel({ modelData: createDraft('former-default') });
    await deleteSystemModels({ modelIds: [modelId] });
    // 历史数据可能保留旧的启用状态，默认模型校验必须独立识别软删除。
    await getAIModelCollection().updateOne(
      { _id: new Types.ObjectId(modelId) },
      { $set: { isActive: true } }
    );
    const catalogBefore = await findOneAIModelCatalogDoc();
    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };

    await expect(updateSystemDefaultModels({ llm: modelId }, { audit })).rejects.toThrow(
      ModelErrEnum.unExist
    );

    await expect(findOneAIModelCatalogDoc()).resolves.toEqual(catalogBefore);
    await expect(
      findTeamAuditDocs({
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL
      })
    ).resolves.toEqual([]);
  });

  it('commits lifecycle changes before enqueue and recovers a failed import delivery', async () => {
    // 公共 BullMQ 替身复用同一队列，单独观察下架任务，避免把它当成引用扫描。
    const schedule = vi.spyOn(modelDeprecationMQService, 'addJob').mockResolvedValue(undefined);
    const cancel = vi.spyOn(modelDeprecationMQService, 'cancelJobs').mockResolvedValue(undefined);
    const enqueue = vi.spyOn(modelIssueScanMQService.getQueue(), 'add');
    const context = { scope: ModelScopeEnum.system } as const;
    const catalog = injectRepo(AIModelCatalogRepoToken);
    const changesAt = (index: number) => {
      const data = enqueue.mock.calls[index]?.[1];
      expect(data?.scope).toBe('system');
      return data?.delta?.changes;
    };
    const draft = createDraft('lifecycle-change');
    const { modelId } = await createSystemModel({ modelData: draft });
    const retained = await createSystemModel({ modelData: createDraft('lifecycle-retained') });
    const removed = await createSystemModel({ modelData: createDraft('lifecycle-removed') });
    expect(enqueue).not.toHaveBeenCalled();

    const plannedDeprecationAt = getDeprecationDayStart(
      new Date(Date.now() + 45 * MODEL_DEPRECATION_DAY_MS)
    );
    await updateSystemModel({ modelId, modelData: { ...draft, plannedDeprecationAt } });
    const firstCommitRevision = await readSystemCatalogRevision();
    expect(schedule).toHaveBeenCalledExactlyOnceWith(
      { modelId, plannedDeprecationAt, action: 'disable' },
      plannedDeprecationAt.getTime()
    );
    expect(changesAt(0)).toMatchObject({
      [modelId]: {
        modelScope: 'system',
        initialStatus: 'active',
        window: { lastRevision: firstCommitRevision, nextStatus: 'upcoming_deprecation' }
      }
    });

    // 模拟 Worker 在下一次变更前完成扫描。
    await catalog.acknowledgeIssueScans({ scope: context, revisions: [firstCommitRevision] });
    await updateModelStatus({ modelIds: [modelId, retained.modelId], isActive: false });
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ modelId, plannedDeprecationAt });
    expect(changesAt(1)).toMatchObject({
      [modelId]: {
        initialStatus: 'upcoming_deprecation',
        window: { lastRevision: firstCommitRevision + 1, nextStatus: 'disabled' }
      },
      [retained.modelId]: {
        initialStatus: 'active',
        window: { lastRevision: firstCommitRevision + 1, nextStatus: 'disabled' }
      }
    });
    await updateModelStatus({ modelIds: [modelId, retained.modelId], isActive: false });
    expect(enqueue).toHaveBeenCalledTimes(2);
    await catalog.acknowledgeIssueScans({ scope: context, revisions: [firstCommitRevision + 1] });

    await deleteSystemModels({ modelIds: [modelId] });
    expect(changesAt(2)).toMatchObject({
      [modelId]: {
        initialStatus: 'disabled',
        window: { lastRevision: firstCommitRevision + 3, nextStatus: 'invalid' }
      }
    });

    await catalog.acknowledgeIssueScans({ scope: context, revisions: [firstCommitRevision + 3] });
    const update = {
      config: [
        {
          ...createDraft('lifecycle-retained'),
          modelId: retained.modelId
        },
        { ...createDraft('lifecycle-added'), modelId: 'source-lifecycle-added' }
      ]
    };
    let revisionWhenEnqueued: number | undefined;
    enqueue.mockImplementationOnce(async () => {
      revisionWhenEnqueued = await readSystemCatalogRevision();
      throw new Error('Redis unavailable');
    });

    await expect(importSystemModels(update)).resolves.toBeDefined();

    expect(await readSystemCatalogRevision()).toBe(firstCommitRevision + 4);
    expect(getCachedSystemModelHandle()?.revision).toBe(firstCommitRevision + 4);
    expect(revisionWhenEnqueued).toBe(firstCommitRevision + 4);
    expect(await findOneAIModelDoc({ model: 'lifecycle-added' })).not.toBeNull();
    const pending = await injectRepo(AIModelCatalogRepoToken).listPendingIssueScans(context);
    expect(pending).toMatchObject([{ revision: firstCommitRevision + 4 }]);
    expect(changesAt(3)).toBeDefined();

    await recoverModelIssueScans(vi.fn());
    expect(enqueue).toHaveBeenCalledTimes(5);
    expect(await catalog.listPendingIssueScans(context)).toEqual(pending);
    expect(enqueue.mock.calls[4]?.[1].delta?.dueAt).toBe(pending[0].dueAt);
    const importedChanges = changesAt(4);
    expect(importedChanges).toMatchObject({
      [removed.modelId]: {
        initialStatus: 'active',
        window: { lastRevision: firstCommitRevision + 4, nextStatus: 'invalid' }
      },
      [retained.modelId]: {
        initialStatus: 'disabled',
        window: { lastRevision: firstCommitRevision + 4, nextStatus: 'active' }
      }
    });
    expect(Object.keys(importedChanges ?? {})).toHaveLength(2);
    const retainedDoc = await findAIModelDocById(retained.modelId);
    expect(retainedDoc).toMatchObject({ isActive: true });
    expect(retainedDoc?.deleteTime ?? null).toBeNull();
    expect(await findAIModelDocById(removed.modelId)).toMatchObject({
      isActive: false,
      deleteTime: expect.any(Date)
    });
  });

  it('rolls back the model, revision and pending scan if MongoDB rejects commit', async () => {
    const { modelId } = await createSystemModel({ modelData: createDraft('commit-failure') });
    const deliver = vi.spyOn(modelIssueScanMQService, 'deliverPending');
    const client = connectionMongo.connection.getClient();
    const startSession = client.startSession.bind(client);
    vi.spyOn(client, 'startSession').mockImplementationOnce((options) => {
      const session = startSession(options);
      vi.spyOn(session, 'commitTransaction').mockRejectedValueOnce(
        new connectionMongo.mongo.MongoServerError({ message: 'Commit rejected' })
      );
      return session;
    });

    await expect(updateModelStatus({ modelIds: [modelId], isActive: false })).rejects.toThrow(
      'Commit rejected'
    );

    const context = { scope: ModelScopeEnum.system } as const;
    expect(deliver).not.toHaveBeenCalled();
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    expect(await readSystemCatalogRevision()).toBe(1);
    expect(await injectRepo(AIModelCatalogRepoToken).listPendingIssueScans(context)).toEqual([]);
  });

  it('keeps concurrent lifecycle changes when acknowledging an earlier revision', async () => {
    const { modelId } = await createSystemModel({ modelData: createDraft('concurrent-status') });
    const enqueue = vi.spyOn(modelIssueScanMQService.getQueue(), 'add');
    const deliver = vi.spyOn(modelIssueScanMQService, 'deliverPending');
    const context = { scope: ModelScopeEnum.system } as const;
    const firstEnqueue = Promise.withResolvers<void>();
    const accept = Promise.withResolvers<void>();
    const defaultAdd = enqueue.getMockImplementation();
    if (!defaultAdd) throw new Error('Expected the fixture queue implementation');
    enqueue.mockImplementationOnce(async (...args) => {
      firstEnqueue.resolve();
      await accept.promise;
      return defaultAdd(...args);
    });

    const first = updateModelStatus({ modelIds: [modelId], isActive: false });
    await Promise.race([firstEnqueue.promise, first]);
    // 第一笔投递尚未返回时，第二笔提交后投递失败。
    deliver.mockRejectedValueOnce(new Error('Second delivery unavailable'));
    try {
      await updateModelStatus({ modelIds: [modelId], isActive: true });
    } finally {
      accept.resolve();
      await first;
    }

    const catalog = injectRepo(AIModelCatalogRepoToken);
    expect(await catalog.listPendingIssueScans(context)).toMatchObject([
      { revision: 2 },
      { revision: 3 }
    ]);
    await catalog.acknowledgeIssueScans({ scope: context, revisions: [2] });
    expect(await catalog.listPendingIssueScans(context)).toMatchObject([
      { revision: 3, changes: [{ initialStatus: 'disabled', nextStatus: 'active' }] }
    ]);
    await recoverModelIssueScans(vi.fn());
    expect(await catalog.listPendingIssueScans(context)).toMatchObject([{ revision: 3 }]);
    expect(enqueue).toHaveBeenCalledTimes(2);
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
