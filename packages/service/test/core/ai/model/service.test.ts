import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { AIModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import {
  ImportedSystemModelSchema,
  UpdateSystemModelsWithJsonBodySchema
} from '@fastgpt/global/openapi/core/ai/model/api';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { serviceEnv } from '@fastgpt/service/env';
import { clearTeamAuditCollection, findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { modelIssueScanMQService } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { withChannelWriteLock } from '@fastgpt/service/core/ai/model/channel/lock';
import { LeaseCache } from '@fastgpt/dal/redis/caches/lease';
import { findDeletedModelSummaries } from '@fastgpt/service/core/ai/model/deleted';
import {
  iterateScheduledSystemModels,
  MAX_MODEL_DEPRECATION_CANDIDATES,
  MAX_MODEL_DEPRECATION_NAME_BYTES,
  syncScheduledModelDeprecations
} from '@fastgpt/service/core/ai/model/deprecation';
import { formatDbModelToRuntimeModel } from '@fastgpt/service/core/ai/model/runtime';
import { formatDbModelToDocumentData } from '@fastgpt/service/core/ai/model/transform';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { sortModelOrderItems } from '@fastgpt/global/core/ai/model/order';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  clearTeamModelCatalogCache,
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import {
  clearAIModelCollections,
  countAIModelDocs,
  createAIModel,
  findAIModelDocById,
  findAIModelDocs,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import {
  createModel,
  createModelsFromTemplates,
  deleteModels,
  importSystemModels,
  updateModel,
  updateModelOrder,
  updateModelStatus
} from '@fastgpt/service/core/ai/model/service';
import { updateSystemDefaultModels } from '@fastgpt/service/core/ai/model/default/service';
import { modelStatusProbeRecordService } from '@fastgpt/service/core/ai/modelStatus/recordService';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';
import {
  clearResourcePermissionCollection,
  countResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const proxy = vi.hoisted(() => ({ append: vi.fn(), rename: vi.fn(), remove: vi.fn() }));
vi.unmock('@fastgpt/service/support/user/audit/util');
// 只替换渠道 I/O 边界，模型、版本和 ACL 更新均执行真实数据库实现。
vi.mock('@fastgpt/service/core/ai/model/channel/binding', () => ({
  appendModelsToChannels: proxy.append,
  syncModelNameInChannels: proxy.rename,
  removeModelsFromChannels: proxy.remove
}));

beforeAll(async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/service/common/mongo/sessionRun')>(
    '@fastgpt/service/common/mongo/sessionRun'
  );
  vi.mocked(mongoSessionRun).mockImplementation(actual.mongoSessionRun);
});
const owner = { channelType: 'system' as const };
const draft = {
  scope: ModelScopeEnum.system as const,
  type: ModelTypeEnum.llm as const,
  provider: 'OpenAI',
  model: 'original',
  name: 'Original',
  isActive: true,
  config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
};

beforeEach(async () => {
  await Promise.all([
    clearAIModelCollections(),
    clearResourcePermissionCollection(),
    connectionMongo.connection.collection('model_status_probe_records').deleteMany({})
  ]);
  publishSystemModelHandle(undefined);
  global.systemInstanceConfig = createDefaultInstanceConfig();
  proxy.append.mockReset().mockResolvedValue({ addedModelsByChannel: [], failures: [] });
  proxy.rename.mockReset().mockResolvedValue(undefined);
  proxy.remove.mockReset().mockResolvedValue(undefined);
});

describe('scheduled system model deprecation', () => {
  const proUrl = serviceEnv.PRO_URL;
  const scope = { scope: ModelScopeEnum.system } as const;
  const deadline = new Date('2027-03-31T00:00:00+08:00');
  const warning = new Date('2027-01-30T10:00:00+08:00');
  const shutdown = new Date('2027-03-31T10:00:00+08:00');
  const soon = new Date('2027-01-25T00:00:00+08:00');

  beforeEach(async () => {
    await clearTeamAuditCollection();
    Object.assign(serviceEnv, { PRO_URL: 'https://pro.example.com' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T08:00:00+08:00'));
    vi.spyOn(modelIssueScanMQService, 'deliverPending').mockResolvedValue(undefined);
  });

  afterEach(() => {
    Object.assign(serviceEnv, { PRO_URL: proUrl });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps ordinary edits and legacy warning cleanup available on community deployments', async () => {
    Object.assign(serviceEnv, { PRO_URL: undefined });
    const legacy = await insertAIModelRawDoc({ ...draft, isUpcomingDeprecation: true });
    const modelId = legacy._id.toHexString();
    await updateModel({ ...owner, modelId, modelData: { ...draft, name: 'Edited' } });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      name: 'Edited',
      isUpcomingDeprecation: true
    });
    await updateModel({ ...owner, modelId, modelData: { ...draft, plannedDeprecationAt: null } });
    expect(await findAIModelDocById(modelId)).toMatchObject({ isUpcomingDeprecation: false });
  });

  it('requires clearing a future date before reactivation after a downgrade', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, plannedDeprecationAt: soon }
    });
    Object.assign(serviceEnv, { PRO_URL: undefined });
    const modelIds = [modelId];
    await updateModelStatus({ ...owner, modelIds, isActive: false });
    await expect(updateModelStatus({ ...owner, modelIds, isActive: true })).rejects.toThrow(
      SystemErrEnum.commercialFeature
    );
    expect(await findAIModelDocById(modelId)).toMatchObject({
      isActive: false,
      isUpcomingDeprecation: false,
      plannedDeprecationAt: soon
    });
    await updateModel({ ...owner, modelId, modelData: { ...draft, plannedDeprecationAt: null } });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      isActive: true,
      isUpcomingDeprecation: false,
      plannedDeprecationAt: null
    });
  });

  it('commits and audits each transition once and returns only models in the reminder window', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, plannedDeprecationAt: deadline, isUpcomingDeprecation: true }
    });
    const info = vi.spyOn(getLogger(LogCategories.MODULE.AI.MODEL), 'info');
    const catalog = injectRepo(AIModelCatalogRepoToken);
    const planned = { _id: modelId, plannedDeprecationAt: deadline };
    expect(await syncScheduledModelDeprecations(new Date('2027-01-29T10:00:00+08:00'))).toEqual([]);
    expect(await catalog.readRevision({ scope })).toBe(1);

    vi.setSystemTime(warning);
    expect(await syncScheduledModelDeprecations(warning)).toEqual([]);
    expect(
      await syncScheduledModelDeprecations(new Date('2027-03-01T10:00:00+08:00'))
    ).toMatchObject([{ ...planned, isUpcomingDeprecation: true }]);
    expect(getCachedSystemModelHandle()?.getActiveModels()).toMatchObject([
      { modelId, isUpcomingDeprecation: true, plannedDeprecationAt: deadline }
    ]);
    // 日期零点不会改变开关，直到定时扫描实际提交。
    vi.setSystemTime(deadline);
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
    vi.setSystemTime(shutdown);
    await expect(
      Promise.all([
        syncScheduledModelDeprecations(shutdown),
        syncScheduledModelDeprecations(shutdown)
      ])
    ).resolves.toEqual([[], []]);
    expect(info).toHaveBeenCalledTimes(2);
    const auditRepo = injectRepo(TeamAuditRepoToken);
    const { total, list: audits } = await auditRepo.findAdminPage({});
    expect(total).toBe(2);
    expect(audits.toReversed()).toMatchObject([
      {
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        scope: 'system',
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
        metadata: { action: 'warn' }
      },
      {
        scope: 'system',
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS,
        resources: [{ id: modelId, name: draft.name }],
        metadata: {
          trigger: 'system-cron',
          action: 'disable',
          isActive: 'false',
          plannedDeprecationAt: deadline.toISOString()
        }
      }
    ]);
    expect(audits.every(({ tmbId }) => !tmbId)).toBe(true);
    const status = { events: [AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS] };
    expect(await auditRepo.countAdminLogs(status)).toBe(1);
    const ids = await auditRepo.findAdminLogIds(status);
    expect(ids).toEqual([audits[0]._id]);
    expect(await auditRepo.findAdminLogsByIds({ ids })).toEqual([audits[0]]);
    expect(info).toHaveBeenLastCalledWith('Scheduled system model status changed', {
      trigger: 'system-cron',
      modelId,
      action: 'disable',
      plannedDeprecationAt: deadline,
      changedAt: shutdown
    });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      plannedDeprecationAt: deadline,
      isActive: false,
      isUpcomingDeprecation: false
    });
    expect(getCachedSystemModelHandle()?.getActiveModels()).toEqual([]);
    expect(await catalog.readRevision({ scope })).toBe(3);
    expect(await catalog.listPendingIssueScans(scope)).toMatchObject([
      {
        revision: 2,
        changes: [{ modelId, initialStatus: 'active', nextStatus: 'upcoming_deprecation' }]
      },
      {
        revision: 3,
        changes: [{ modelId, initialStatus: 'upcoming_deprecation', nextStatus: 'disabled' }]
      }
    ]);
    expect(modelIssueScanMQService.deliverPending).toHaveBeenCalledTimes(2);

    await updateModelStatus({ ...owner, modelIds: [modelId], isActive: true });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      plannedDeprecationAt: null,
      isActive: true
    });
  });

  it('keeps an undated legacy warning until explicitly cleared and rejects nonfuture dates', async () => {
    const legacy = await insertAIModelRawDoc({ ...draft, isUpcomingDeprecation: true });
    const modelId = legacy._id.toHexString();
    await updateModel({
      ...owner,
      modelId,
      modelData: { ...draft, name: 'Edited', isUpcomingDeprecation: false }
    });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      name: 'Edited',
      isUpcomingDeprecation: true
    });
    await updateModel({ ...owner, modelId, modelData: { ...draft, plannedDeprecationAt: null } });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      plannedDeprecationAt: null,
      isUpcomingDeprecation: false
    });
    const today = new Date('2027-01-01T00:00:00+08:00');
    await expect(
      updateModel({ ...owner, modelId, modelData: { ...draft, plannedDeprecationAt: today } })
    ).rejects.toThrow('error_future_deadline');
    await expect(
      createModel({ ...owner, modelData: { ...draft, model: 'past', plannedDeprecationAt: today } })
    ).rejects.toThrow('error_future_deadline');
    expect(await countAIModelDocs({})).toBe(1);
    expect(await Array.fromAsync(iterateScheduledSystemModels())).toEqual([]);
  });

  it('recalculates warning on reactivation and skips rescheduled or deleted models', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, plannedDeprecationAt: soon }
    });
    const plain = await createModel({ ...owner, modelData: { ...draft, model: 'plain' } });
    const modelIds = [modelId, plain.modelId];
    expect(await findAIModelDocById(modelId)).toMatchObject({ isUpcomingDeprecation: true });
    await updateModelStatus({ ...owner, modelIds, isActive: false });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      isActive: false,
      isUpcomingDeprecation: false,
      plannedDeprecationAt: soon
    });
    expect(await findAIModelDocById(plain.modelId)).toMatchObject({ isActive: false });
    await updateModelStatus({ ...owner, modelIds, isActive: true });
    await updateModel({ ...owner, modelId, modelData: { ...draft, name: 'Edited' } });
    expect(await findAIModelDocById(modelId)).toMatchObject({
      isActive: true,
      isUpcomingDeprecation: true,
      plannedDeprecationAt: soon
    });
    await updateModel({
      ...owner,
      modelId,
      modelData: { ...draft, plannedDeprecationAt: deadline }
    });
    expect(await syncScheduledModelDeprecations(soon)).toEqual([]);
    expect(await findAIModelDocById(modelId)).toMatchObject({
      isActive: true,
      isUpcomingDeprecation: false,
      plannedDeprecationAt: deadline
    });
    await deleteModels({ ...owner, modelIds: [modelId] });
    expect(await syncScheduledModelDeprecations(shutdown)).toEqual([]);
    expect(await findAIModelDocById(modelId)).toMatchObject({
      deleteTime: expect.any(Date),
      plannedDeprecationAt: null
    });
    expect(await injectRepo(AIModelCatalogRepoToken).readRevision({ scope })).toBe(7);
  });

  it('round-trips disabled history via JSON without allowing an expired model to go live', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, isActive: false, plannedDeprecationAt: soon }
    });
    vi.setSystemTime(deadline);
    const stored = await findAIModelDocById(modelId);
    const exported = ImportedSystemModelSchema.parse({
      ...formatDbModelToDocumentData(stored!),
      modelId
    });
    expect(exported.plannedDeprecationAt).toEqual(soon);
    await clearAIModelCollections();
    const parsed = UpdateSystemModelsWithJsonBodySchema.parse({
      config: JSON.stringify([exported])
    });
    await importSystemModels(parsed);
    const [restored] = await findAIModelDocs({ deleteTime: null });
    expect(restored).toMatchObject({
      plannedDeprecationAt: soon,
      isActive: false,
      isUpcomingDeprecation: false
    });
    await expect(
      importSystemModels({ config: [{ ...parsed.config[0], isActive: true }] })
    ).rejects.toThrow('error_future_deadline');
    await expect(
      updateModel({
        ...owner,
        modelId: restored._id,
        modelData: { ...draft, isActive: false, plannedDeprecationAt: soon }
      })
    ).rejects.toThrow('error_future_deadline');
    expect(await Array.fromAsync(iterateScheduledSystemModels())).toEqual([]);
  });

  it('rolls back a failed transition and suppresses audit, revision and scans for stale dates', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, plannedDeprecationAt: deadline }
    });
    const catalog = resolveRepoInstance(AIModelCatalogRepoToken);
    const info = vi.spyOn(getLogger(LogCategories.MODULE.AI.MODEL), 'info');
    vi.spyOn(catalog, 'appendPendingIssueScan').mockRejectedValueOnce(new Error('scan failed'));
    await expect(syncScheduledModelDeprecations(shutdown)).rejects.toThrow('scan failed');
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });

    // 模拟游标已读取到管理员改期前的旧快照，仓储须按下架日复核。
    vi.spyOn(
      resolveRepoInstance(AIModelRepoToken),
      'iterateScheduledSystemModels'
    ).mockImplementationOnce(async function* () {
      yield { _id: modelId, name: draft.name, plannedDeprecationAt: soon };
    });
    expect(await syncScheduledModelDeprecations(shutdown)).toEqual([]);
    expect(await catalog.readRevision({ scope })).toBe(1);
    expect(await catalog.listPendingIssueScans(scope)).toEqual([]);
    expect(modelIssueScanMQService.deliverPending).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(await findTeamAuditDocs()).toEqual([]);
    expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: true });
  });

  it('repairs a stale warning outside D-60 and catches up overdue shutdowns before returning candidates', async () => {
    const far = await insertAIModelRawDoc({
      ...draft,
      plannedDeprecationAt: deadline,
      isUpcomingDeprecation: true
    });
    const overdue = await insertAIModelRawDoc({
      ...draft,
      model: 'overdue',
      plannedDeprecationAt: soon
    });
    await insertAIModelRawDoc({ ...draft, model: 'legacy', isUpcomingDeprecation: true });
    const now = new Date('2027-01-26T10:00:00+08:00');
    expect(await syncScheduledModelDeprecations(now)).toEqual([]);
    expect(await findAIModelDocById(overdue._id)).toMatchObject({
      isActive: false,
      plannedDeprecationAt: soon,
      isUpcomingDeprecation: false
    });
    expect(await findAIModelDocById(far._id)).toMatchObject({
      isActive: true,
      isUpcomingDeprecation: false
    });
    await syncScheduledModelDeprecations(now);
    const catalog = injectRepo(AIModelCatalogRepoToken);
    expect(await catalog.readRevision({ scope })).toBe(2);
    expect(await catalog.listPendingIssueScans(scope)).toContainEqual(
      expect.objectContaining({
        changes: [
          expect.objectContaining({
            modelId: far._id.toHexString(),
            initialStatus: 'upcoming_deprecation',
            nextStatus: 'active'
          })
        ]
      })
    );
  });

  it('reloads the catalog once for eight committed changes across 109 scheduled models', async () => {
    const repo = resolveRepoInstance(AIModelRepoToken);
    await repo.createMany({
      items: Array.from({ length: 109 }, (_, i) => ({
        ...draft,
        model: `model-${i}`,
        plannedDeprecationAt: i < 8 ? soon : deadline
      }))
    });
    const read = vi.spyOn(repo, 'listByScope');
    expect(await syncScheduledModelDeprecations(soon)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(getCachedSystemModelHandle()?.getActiveModels()).toHaveLength(101);
    expect(
      await findTeamAuditDocs({ event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS })
    ).toHaveLength(8);
    await syncScheduledModelDeprecations(soon);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('publishes committed changes when the next cursor read fails', async () => {
    const { modelId } = await createModel({
      ...owner,
      modelData: { ...draft, plannedDeprecationAt: soon }
    });
    vi.spyOn(
      resolveRepoInstance(AIModelRepoToken),
      'iterateScheduledSystemModels'
    ).mockImplementationOnce(async function* () {
      yield { _id: modelId, name: draft.name, plannedDeprecationAt: soon };
      throw new Error('cursor interrupted');
    });
    await expect(syncScheduledModelDeprecations(shutdown)).rejects.toThrow('cursor interrupted');
    expect(getCachedSystemModelHandle()?.getActiveModels()).toEqual([]);
    expect(await syncScheduledModelDeprecations(shutdown)).toEqual([]);
    expect(await findTeamAuditDocs()).toHaveLength(1);
  });

  it.each([
    { count: MAX_MODEL_DEPRECATION_CANDIDATES + 1, name: 'model' },
    { count: 2, name: '模'.repeat(Math.floor(MAX_MODEL_DEPRECATION_NAME_BYTES / 4)) }
  ])(
    'rejects oversized reminder snapshots without skipping later shutdowns ($count models)',
    async ({ count, name }) => {
      const { modelId } = await createModel({
        ...owner,
        modelData: { ...draft, plannedDeprecationAt: soon }
      });
      vi.spyOn(
        resolveRepoInstance(AIModelRepoToken),
        'iterateScheduledSystemModels'
      ).mockImplementationOnce(async function* () {
        for (let i = 0; i < count; i++) {
          yield {
            _id: new Types.ObjectId().toHexString(),
            name,
            plannedDeprecationAt: deadline,
            isUpcomingDeprecation: true
          };
        }
        yield { _id: modelId, name: draft.name, plannedDeprecationAt: soon };
      });
      await expect(
        syncScheduledModelDeprecations(new Date('2027-03-01T10:00:00+08:00'))
      ).rejects.toThrow(RangeError);
      expect(await findAIModelDocById(modelId)).toMatchObject({ isActive: false });
      expect(getCachedSystemModelHandle()?.getActiveModels()).toEqual([]);
    }
  );

  it('assigns local IDs on import and clears omitted plans regardless of the legacy warning flag', async () => {
    const foreignId = new Types.ObjectId().toString();
    await importSystemModels({
      config: [{ ...draft, modelId: foreignId, plannedDeprecationAt: soon }]
    });
    const [stored] = await Array.fromAsync(iterateScheduledSystemModels());
    expect(stored._id).not.toBe(foreignId);
    expect(stored.isUpcomingDeprecation).toBe(true);
    await importSystemModels({
      config: [{ ...draft, modelId: stored._id, isUpcomingDeprecation: true }]
    });
    expect(await findAIModelDocById(stored._id)).toMatchObject({
      plannedDeprecationAt: null,
      isUpcomingDeprecation: false
    });
    expect(await Array.fromAsync(iterateScheduledSystemModels())).toEqual([]);
  });
});

describe('model lifecycle', () => {
  it.each([
    { type: 'duration' as const, unitPrice: 0.2 },
    { type: 'tokens' as const, inputPrice: 10, outputPrice: 20 }
  ])('round-trips STT $type pricing through Mongo and the runtime catalog', async (pricing) => {
    const created = await createModel({
      ...owner,
      modelData: { ...draft, type: ModelTypeEnum.stt, config: {}, pricing }
    });
    const stored = await findAIModelDocById(created.modelId);
    expect(stored?.pricing).toMatchObject(pricing);
    expect(
      getCachedSystemModelHandle()
        ?.getSystemModels()
        .find((model) => model.modelId === created.modelId)?.pricing
    ).toEqual(pricing);
    const changed =
      pricing.type === 'tokens'
        ? { type: 'duration' as const, unitPrice: 0.2 }
        : { type: 'tokens' as const, inputPrice: 20, outputPrice: 30 };
    await updateModel({
      ...owner,
      modelId: created.modelId,
      modelData: { ...draft, type: ModelTypeEnum.stt, config: {}, pricing: changed }
    });
    expect((await findAIModelDocById(created.modelId))?.pricing).toMatchObject(changed);
  });

  it('reads legacy STT database pricing without writing it back', async () => {
    const raw = { ...draft, type: ModelTypeEnum.stt, config: {}, pricing: { unitPrice: 0.2 } };
    const { _id: insertedId } = await insertAIModelRawDoc(raw);
    const stored = await findAIModelDocById(insertedId);
    expect(formatDbModelToRuntimeModel(stored!, { fallbackProvider: true }).pricing).toEqual({
      type: 'duration',
      unitPrice: 0.2
    });
    expect((await findAIModelDocById(insertedId))?.pricing).toEqual({ unitPrice: 0.2 });
  });

  it('rewrites complete order with consecutive ranks without changing runtime fallback order', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({ ...owner, modelData: { ...draft, model: 'second' } });

    // 完整顺序保存后，rank 从 1 开始连续赋值。
    await updateModelOrder({
      ...owner,
      modelIds: [first.modelId, second.modelId]
    });

    const orderedModels = await findAIModelDocs(
      { scope: ModelScopeEnum.system, deleteTime: null },
      { sort: { sortOrder: 1 } }
    );
    expect(orderedModels.map(({ model }) => model)).toEqual(['original', 'second']);
    expect(orderedModels.map(({ sortOrder }) => sortOrder)).toEqual([1, 2]);

    // 自定义顺序只用于管理员展示；ModelHandle 保持原有 `_id DESC` 的默认回退次序。
    expect(
      getCachedSystemModelHandle()
        ?.getSystemModels()
        .map((model) => model.modelId)
    ).toEqual([second.modelId, first.modelId]);
    expect(getCachedSystemModelHandle()?.getDefaultModelIds()[ModelTypeEnum.llm]).toBe(
      second.modelId
    );

    await expect(
      updateModelOrder({
        ...owner,
        modelIds: [first.modelId, '68ad85a7463006c963799a07']
      })
    ).rejects.toThrow('modelUnExist');
  });

  it('normalizes 24-hex model IDs in updateModelOrder and rejects case-duplicate IDs', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({ ...owner, modelData: { ...draft, model: 'second-upper' } });

    await updateModelOrder({
      ...owner,
      modelIds: [first.modelId.toUpperCase(), second.modelId.toUpperCase()]
    });

    const orderedModels = await findAIModelDocs(
      { scope: ModelScopeEnum.system, deleteTime: null },
      { sort: { sortOrder: 1 } }
    );
    expect(orderedModels.map(({ model }) => model)).toEqual(['original', 'second-upper']);
    expect(orderedModels.map(({ sortOrder }) => sortOrder)).toEqual([1, 2]);

    await expect(
      updateModelOrder({
        ...owner,
        modelIds: [first.modelId, first.modelId.toUpperCase()]
      })
    ).rejects.toThrow(ModelErrEnum.unExist);
  });

  it('places newly created, template-installed and JSON-imported models at the top with leading rank 0', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({ ...owner, modelData: { ...draft, model: 'second' } });
    await updateModelOrder({
      ...owner,
      modelIds: [first.modelId, second.modelId]
    });

    // 模拟历史未设置 sortOrder 的存量模型，应始终保留在末尾兜底。
    await createAIModel({ ...draft, model: 'legacy-unranked' });

    await createModel({ ...owner, modelData: { ...draft, model: 'newer' } });
    const newest = await createModel({ ...owner, modelData: { ...draft, model: 'newest' } });
    const afterSingleCreate = sortModelOrderItems(
      await findAIModelDocs({ scope: ModelScopeEnum.system }, { sort: { _id: -1 } })
    );
    expect(afterSingleCreate.map(({ model, sortOrder }) => ({ model, sortOrder }))).toEqual([
      { model: 'newest', sortOrder: 0 },
      { model: 'newer', sortOrder: 0 },
      { model: 'original', sortOrder: 1 },
      { model: 'second', sortOrder: 2 },
      { model: 'legacy-unranked', sortOrder: undefined }
    ]);

    const templates = await import('@fastgpt/service/core/ai/model/template');
    const tplA = { ...draft, model: 'tpl-a', sortOrder: 99 };
    const tplB = { ...draft, model: 'tpl-b', sortOrder: 88 };
    const templateSpy = vi
      .spyOn(templates, 'refreshModelTemplates')
      .mockResolvedValue([draft, tplA, tplB]);
    try {
      await createModelsFromTemplates({
        ...owner,
        templates: [draft, tplA, tplB].map(({ model, type }) => ({ model, type }))
      });
    } finally {
      templateSpy.mockRestore();
    }

    const afterTemplateCreate = sortModelOrderItems(
      await findAIModelDocs({ scope: ModelScopeEnum.system }, { sort: { _id: -1 } })
    );
    expect(afterTemplateCreate.map(({ model, sortOrder }) => ({ model, sortOrder }))).toEqual([
      { model: 'tpl-b', sortOrder: 0 },
      { model: 'tpl-a', sortOrder: 0 },
      { model: 'newest', sortOrder: 0 },
      { model: 'newer', sortOrder: 0 },
      { model: 'original', sortOrder: 1 },
      { model: 'second', sortOrder: 2 },
      { model: 'legacy-unranked', sortOrder: undefined }
    ]);

    // 手动保存完整顺序后，所有置顶 `0` 与缺省值会被统一归一化为连续的 1..N。
    await updateModelOrder({
      ...owner,
      modelIds: afterTemplateCreate.map(({ _id }) => String(_id))
    });

    await importSystemModels({
      config: [
        { ...draft, modelId: newest.modelId, model: 'newest' },
        { ...draft, modelId: 'external-json-a', model: 'json-a' },
        { ...draft, modelId: first.modelId, model: 'original' },
        { ...draft, modelId: 'external-json-b', model: 'json-b' }
      ]
    });

    const runtimeOrderedModels = await findAIModelDocs(
      { scope: ModelScopeEnum.system, deleteTime: null },
      { sort: { _id: -1 } }
    );
    const afterJsonImport = sortModelOrderItems(runtimeOrderedModels);
    expect(afterJsonImport.map(({ model, sortOrder }) => ({ model, sortOrder }))).toEqual([
      { model: 'json-b', sortOrder: 0 },
      { model: 'json-a', sortOrder: 0 },
      { model: 'newest', sortOrder: 3 },
      { model: 'original', sortOrder: 5 }
    ]);
    // create 与 upsert 的 ObjectId 可能分别由客户端和服务端生成，同秒内不能按导入先后推断大小。
    // 管理列表继续验证 rank；运行目录和默认回退独立按数据库的 `_id DESC` 校验。
    const handle = getCachedSystemModelHandle();
    expect(handle?.getSystemModels().map((model) => model.modelId)).toEqual(
      runtimeOrderedModels.map((model) => String(model._id))
    );
    expect(handle?.getDefaultModelIds().llm).toBe(String(runtimeOrderedModels[0]._id));
  });

  it('preserves stable identity and synchronizes an edited upstream identifier', async () => {
    const model = await createModel({ ...owner, modelData: draft, channelIds: [1] });
    await updateModel({
      ...owner,
      modelId: model.modelId,
      modelData: { ...draft, model: 'renamed' }
    });
    expect((await findAIModelDocById(model.modelId))?.model).toBe('renamed');
    expect(proxy.rename).toHaveBeenCalledWith(
      expect.objectContaining({ oldModel: 'original', newModel: 'renamed', channelType: 'system' })
    );
  });
  it('keeps a committed creation successful when the channel binding fails', async () => {
    proxy.append.mockRejectedValueOnce(new Error('proxy unavailable'));
    const created = await createModel({ ...owner, modelData: draft, channelIds: [1] });
    const stored = await findAIModelDocById(created.modelId);
    expect(stored?.model).toBe(draft.model);
    expect(stored).not.toHaveProperty('pendingChannelChanges');
    expect(proxy.append).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [draft.model],
        channelIds: [1],
        channelType: 'system',
        tmbId: ''
      })
    );
    expect(proxy.append).toHaveBeenCalledTimes(1);
  });

  it('does not call AI Proxy on duplicate creation or a display name change', async () => {
    const { modelId } = await createModel({ ...owner, modelData: draft });
    await expect(
      createModel({ ...owner, modelData: draft, channelIds: [1] })
    ).rejects.toMatchObject({
      message: ModelErrEnum.alreadyExists
    });
    await updateModel({ ...owner, modelId, modelData: { ...draft, name: 'Renamed display' } });
    expect(proxy.append).not.toHaveBeenCalled();
    expect(proxy.rename).not.toHaveBeenCalled();
  });

  it('binds already installed templates too in one channel batch and tolerates partial channel failure', async () => {
    const templates = await import('@fastgpt/service/core/ai/model/template');
    const second = { ...draft, model: 'second' };
    const templateSpy = vi
      .spyOn(templates, 'refreshModelTemplates')
      .mockResolvedValue([draft, second]);
    try {
      await createModel({ ...owner, modelData: draft });
      proxy.append.mockResolvedValueOnce({
        addedModelsByChannel: [
          { channelId: 1, channelName: 'Channel 1', addedModels: ['original', 'second'] }
        ],
        failures: [{ channelId: 2, error: new Error('second channel failed') }]
      });
      const result = await createModelsFromTemplates({
        ...owner,
        templates: [draft, second].map(({ model, type }) => ({ model, type })),
        channelIds: [1, 2]
      });
      expect(result.models.map(({ model }) => model)).toEqual(['second']);
      expect(proxy.append).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          models: ['original', 'second'],
          channelIds: [1, 2],
          channelType: 'system',
          tmbId: ''
        })
      );
      expect(await countAIModelDocs({})).toBe(2);
    } finally {
      templateSpy.mockRestore();
    }
  });

  it('never replays a failed rename on the next edit', async () => {
    const { modelId } = await createModel({ ...owner, modelData: draft });
    proxy.rename.mockRejectedValueOnce(new Error('proxy unavailable'));
    await updateModel({ ...owner, modelId, modelData: { ...draft, model: 'second' } });
    expect((await findAIModelDocById(modelId))?.model).toBe('second');
    await updateModel({ ...owner, modelId, modelData: { ...draft, model: 'third' } });
    expect(proxy.rename.mock.calls.map(([arg]) => [arg.oldModel, arg.newModel])).toEqual([
      ['original', 'second'],
      ['second', 'third']
    ]);
    expect((await findAIModelDocById(modelId))?.model).toBe('third');
  });
  it('imports stable IDs through the same rename and deletion cleanup used by ordinary CRUD', async () => {
    const retained = await createModel({ ...owner, modelData: draft });
    const removed = await createModel({
      ...owner,
      modelData: { ...draft, model: 'removed' }
    });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.model,
      resourceId: removed.modelId,
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      permission: ReadPermissionVal
    });
    await importSystemModels({
      config: [{ ...draft, modelId: retained.modelId, model: 'imported-name' }]
    });
    expect(await countAIModelDocs({ deleteTime: null })).toBe(1);
    expect((await findAIModelDocById(retained.modelId))?.model).toBe('imported-name');
    expect(await countResourcePermissionDocs({ resourceId: removed.modelId })).toBe(0);
    expect(proxy.rename).toHaveBeenCalledWith(
      expect.objectContaining({ oldModel: 'original', newModel: 'imported-name' })
    );
    expect(proxy.remove).toHaveBeenCalledWith({
      selectUnclaimed: expect.any(Function),
      models: ['removed'],
      channelType: 'system',
      tmbId: ''
    });
  });
  it('keeps committed import renames on failure, continues later renames and cleans deleted mappings', async () => {
    const first = await createModel({ ...owner, modelData: draft });
    const second = await createModel({
      ...owner,
      modelData: { ...draft, model: 'second' }
    });
    await createModel({ ...owner, modelData: { ...draft, model: 'removed' } });
    proxy.rename.mockRejectedValueOnce(new Error('first rename failed'));
    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };
    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const resolveTmbSpy = vi
      .spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId')
      .mockResolvedValue(audit.tmbId);
    try {
      await importSystemModels({
        audit,
        config: [
          { ...draft, modelId: first.modelId, model: 'first-renamed' },
          { ...draft, modelId: second.modelId, model: 'second-renamed' }
        ]
      });
      expect(await findAIModelDocById(first.modelId)).toMatchObject({
        model: 'first-renamed'
      });
      expect((await findAIModelDocById(second.modelId))?.model).toBe('second-renamed');
      expect(proxy.rename).toHaveBeenCalledTimes(2);
      expect(proxy.remove).toHaveBeenCalledWith({
        selectUnclaimed: expect.any(Function),
        models: ['removed'],
        channelType: 'system',
        tmbId: ''
      });
      // 审计以 Mongo 已提交的两次改名为准。
      expect(addAuditSpy).toHaveBeenCalledTimes(1);
      expect(addAuditSpy).toHaveBeenCalledWith({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
        params: {
          totalCount: 2,
          createdCount: 0,
          updatedCount: 2,
          removedCount: 1,
          renamedCount: 2
        }
      });
    } finally {
      addAuditSpy.mockRestore();
      resolveTmbSpy.mockRestore();
    }
  });

  it('audits committed changes during a channel failure, and tracks actual channel bindings on create/template install', async () => {
    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };
    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const resolveTmbSpy = vi
      .spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId')
      .mockResolvedValue(audit.tmbId);
    try {
      // 1. 手动创建时绑定全部失败 -> channelCount 不计入请求数
      proxy.append.mockRejectedValueOnce(new Error('proxy unavailable'));
      const created = await createModel({
        ...owner,
        modelData: draft,
        channelIds: [1, 2],
        audit
      });
      expect(addAuditSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          event: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
          params: {
            model: draft.model,
            modelType: draft.type,
            provider: draft.provider,
            source: 'manual'
          }
        })
      );

      // 2. 渠道故障不回滚模型，审计记录所有已提交的改动。
      addAuditSpy.mockClear();
      proxy.rename.mockRejectedValueOnce(new Error('channel rename failed'));
      await updateModel({
        ...owner,
        modelId: created.modelId,
        modelData: {
          ...draft,
          model: 'renamed-fail',
          pricing: { tiers: [{ inputPrice: 9, outputPrice: 18 }] }
        },
        audit
      });
      expect(addAuditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
          params: { oldModel: draft.model, newModel: 'renamed-fail', changedFields: ['pricing'] }
        })
      );
      await updateModel({ ...owner, modelId: created.modelId, modelData: draft });

      // 3. 模板安装混合已安装模型与新模型：按渠道合并绑定后，已安装模型单独落更新审计，新模型按实际成功绑定数记录 channelCount
      addAuditSpy.mockClear();
      proxy.append.mockClear();
      const second = { ...draft, model: 'template-new', name: 'Template New' };
      const templates = await import('@fastgpt/service/core/ai/model/template');
      const templateSpy = vi
        .spyOn(templates, 'refreshModelTemplates')
        .mockResolvedValue([draft, second]);
      proxy.append.mockResolvedValueOnce({
        addedModelsByChannel: [
          { channelId: 1, channelName: 'Channel 1', addedModels: [draft.model, second.model] },
          { channelId: 2, channelName: 'Channel 2', addedModels: [draft.model] }
        ],
        failures: [{ channelId: 2, error: new Error('channel 2 failed') }]
      });
      try {
        await createModelsFromTemplates({
          ...owner,
          templates: [
            { type: draft.type, model: draft.model },
            { type: second.type, model: second.model }
          ],
          channelIds: [1, 2],
          audit
        });
        expect(proxy.append).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            models: [draft.model, second.model],
            channelIds: [1, 2],
            channelType: 'system',
            tmbId: ''
          })
        );
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
            params: { addedChannels: ['Channel 1', 'Channel 2'] }
          })
        );
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            event: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
            params: expect.objectContaining({
              model: second.model,
              source: 'template',
              channelCount: '1'
            })
          })
        );
      } finally {
        templateSpy.mockRestore();
      }
    } finally {
      addAuditSpy.mockRestore();
      resolveTmbSpy.mockRestore();
    }
  });
  it('recognizes already-installed template models with non-boolean legacy isActive and still binds channels', async () => {
    await insertAIModelRawDoc({
      ...draft,
      model: 'legacy-is-active-template',
      name: 'Legacy Active Template',
      isActive: 'yes'
    });
    const templates = await import('@fastgpt/service/core/ai/model/template');
    const templateSpy = vi.spyOn(templates, 'refreshModelTemplates').mockResolvedValue([
      {
        ...draft,
        model: 'legacy-is-active-template',
        name: 'Legacy Active Template'
      }
    ]);
    try {
      const result = await createModelsFromTemplates({
        ...owner,
        templates: [{ type: draft.type, model: 'legacy-is-active-template' }],
        channelIds: [1]
      });

      expect(result.models).toEqual([]);
      expect(await countAIModelDocs({ model: 'legacy-is-active-template' })).toBe(1);
      expect(proxy.append).toHaveBeenCalledWith(
        expect.objectContaining({
          models: ['legacy-is-active-template'],
          channelIds: [1],
          channelType: 'system',
          tmbId: ''
        })
      );
    } finally {
      templateSpy.mockRestore();
    }
  });

  it('cleans all teams ACL and probe history only for the deleted model', async () => {
    const removed = await createModel({ ...owner, modelData: draft });
    const retained = await createModel({
      ...owner,
      modelData: { ...draft, model: 'retained' }
    });
    for (const modelId of [removed.modelId, retained.modelId]) {
      for (let team = 0; team < 2; team++) {
        await insertResourcePermissionDoc({
          resourceType: PerResourceTypeEnum.model,
          resourceId: modelId,
          teamId: new Types.ObjectId(),
          tmbId: new Types.ObjectId(),
          permission: ReadPermissionVal
        });
      }
      await modelStatusProbeRecordService.createRecord({
        data: {
          modelId,
          model: 'probe',
          name: 'Probe',
          provider: 'OpenAI',
          type: ModelTypeEnum.llm,
          status: ModelStatusProbeStatusEnum.green,
          attempts: 1,
          requestStartedAt: new Date(),
          requestEndedAt: new Date()
        }
      });
    }
    await deleteModels({ ...owner, modelIds: [removed.modelId] });
    expect(await findAIModelDocById(removed.modelId)).toMatchObject({
      model: 'original',
      name: 'Original',
      type: ModelTypeEnum.llm,
      scope: ModelScopeEnum.system,
      deleteTime: expect.any(Date),
      isActive: false,
      isUpcomingDeprecation: false
    });
    expect(await countResourcePermissionDocs({ resourceId: removed.modelId })).toBe(0);
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId: removed.modelId })
    ).toBe(0);
    expect(await countResourcePermissionDocs({ resourceId: retained.modelId })).toBe(2);
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId: retained.modelId })
    ).toBe(1);
    expect(await findAIModelDocById(retained.modelId)).toBeTruthy();
    expect(
      getCachedSystemModelHandle()
        ?.getAllModels()
        .map((model) => model.modelId)
    ).toEqual([retained.modelId]);
    expect(getCachedSystemModelHandle()?.revision).toBe(3);
    const recreated = await createModel({ ...owner, modelData: draft });
    expect(recreated.modelId).not.toBe(removed.modelId);
    expect(
      await findDeletedModelSummaries({
        teamId: String(new Types.ObjectId()),
        modelIds: [removed.modelId, recreated.modelId, 'legacy-model-id']
      })
    ).toEqual([
      {
        _id: removed.modelId,
        name: 'Original',
        provider: draft.provider,
        type: ModelTypeEnum.llm,
        scope: ModelScopeEnum.system,
        deleteTime: expect.any(Date)
      }
    ]);
  });

  it('keeps a committed deletion successful when channel cleanup fails', async () => {
    const model = await createModel({ ...owner, modelData: draft });
    proxy.remove.mockRejectedValueOnce(new Error('proxy unavailable'));
    expect(await deleteModels({ ...owner, modelIds: [model.modelId] })).toEqual(['original']);
    expect(await countAIModelDocs({ deleteTime: null })).toBe(0);
    const stored = await findAIModelDocById(model.modelId);
    expect(stored?.deleteTime).toBeInstanceOf(Date);
    expect(stored).not.toHaveProperty('pendingChannelChanges');
    expect(proxy.remove).toHaveBeenCalledTimes(1);
  });

  it('normalizes uppercase 24-hex default model IDs in updateSystemDefaultModels and skips no-op audit diff', async () => {
    const llm = await createModel({ ...owner, modelData: draft });
    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };
    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const resolveTmbSpy = vi
      .spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId')
      .mockResolvedValue(audit.tmbId);
    try {
      await updateSystemDefaultModels({ llm: llm.modelId.toUpperCase() }, { audit });

      const catalogRepo = injectRepo(AIModelCatalogRepoToken);
      const saved = await catalogRepo.findSystemDefaultModelIds();
      expect(saved.llm).toBe(llm.modelId);
      expect(addAuditSpy).toHaveBeenCalledTimes(1);
      expect(addAuditSpy).toHaveBeenCalledWith({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
        params: { changes: [{ slot: 'llm', newName: 'Original' }] }
      });

      // 历史配置已是相同模型时，用不同大小写再次保存不应产生虚假变更审计
      addAuditSpy.mockClear();
      await connectionMongo.connection
        .collection('ai_default_models')
        .updateOne({}, { $set: { 'defaultModelIds.llm': llm.modelId.toUpperCase() } });
      await updateSystemDefaultModels({ llm: llm.modelId }, { audit });
      expect(addAuditSpy).not.toHaveBeenCalled();
      expect((await catalogRepo.findSystemDefaultModelIds()).llm).toBe(llm.modelId);
    } finally {
      addAuditSpy.mockRestore();
      resolveTmbSpy.mockRestore();
    }
  });

  it('matches existing system models by normalized uppercase modelId in importSystemModels and rejects case-duplicate IDs', async () => {
    const retained = await createModel({ ...owner, modelData: draft });
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.model,
      resourceId: retained.modelId,
      teamId: new Types.ObjectId(),
      tmbId: new Types.ObjectId(),
      permission: ReadPermissionVal
    });
    const audit = {
      userId: new Types.ObjectId().toString(),
      teamId: new Types.ObjectId().toString(),
      tmbId: new Types.ObjectId().toString()
    };
    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const resolveTmbSpy = vi
      .spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId')
      .mockResolvedValue(audit.tmbId);

    try {
      await importSystemModels({
        audit,
        config: [{ ...draft, modelId: retained.modelId.toUpperCase(), model: 'upper-id-renamed' }]
      });
      expect(await countAIModelDocs({ scope: ModelScopeEnum.system, deleteTime: null })).toBe(1);
      expect((await findAIModelDocById(retained.modelId))?.model).toBe('upper-id-renamed');
      expect(await countResourcePermissionDocs({ resourceId: retained.modelId })).toBe(1);
      expect(addAuditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
          params: {
            totalCount: 1,
            createdCount: 0,
            updatedCount: 1,
            removedCount: 0,
            renamedCount: 1
          }
        })
      );

      await expect(
        importSystemModels({
          config: [
            { ...draft, modelId: retained.modelId, model: 'upper-id-renamed' },
            { ...draft, modelId: retained.modelId.toUpperCase(), model: 'second-model' }
          ]
        })
      ).rejects.toThrow(/Duplicate modelId/);
    } finally {
      addAuditSpy.mockRestore();
      resolveTmbSpy.mockRestore();
    }
  });

  it('normalizes uppercase 24-hex snapshot modelIds across createModelHandle authorized fallback, getModelData, and getTeamModels', () => {
    const restrictedId = '65f000000000000000000101';
    const fallbackId = '65f000000000000000000102';
    const memberId = '65f000000000000000000103';
    const upperRestrictedLlm = AIModelDataSchema.parse({
      ...draft,
      modelId: restrictedId.toUpperCase(),
      model: 'upper-restricted',
      config: { ...draft.config, vision: true }
    });
    const upperFallbackLlm = AIModelDataSchema.parse({
      ...draft,
      modelId: fallbackId.toUpperCase(),
      model: 'upper-fallback',
      config: { ...draft.config, vision: false }
    });
    const teamModel = AIModelDataSchema.parse({
      ...draft,
      modelId: '65f000000000000000000104',
      model: 'member-team-llm',
      scope: ModelScopeEnum.team,
      tmbId: memberId
    });
    const handle = createModelHandle({
      models: [upperRestrictedLlm, upperFallbackLlm, teamModel],
      configuredDefaultModelIds: { llm: restrictedId.toUpperCase() },
      revision: 1,
      version: 'v-case'
    });

    const authLower = new Set([fallbackId]);
    expect(handle.getDefaultModelIds(authLower).llm).toBe(upperFallbackLlm.modelId);
    expect(handle.getDefaultModelData('llm', { authorizedIds: authLower }).modelId).toBe(
      upperFallbackLlm.modelId
    );
    expect(
      handle.getModelData(
        { modelId: fallbackId },
        { type: ModelTypeEnum.llm, authorizedIds: new Set([fallbackId.toUpperCase()]) }
      ).modelId
    ).toBe(upperFallbackLlm.modelId);
    expect(handle.getTeamModels(memberId.toUpperCase()).map((m) => m.modelId)).toEqual([
      teamModel.modelId
    ]);
  });
});

describe('team model writes', () => {
  const teamId = new Types.ObjectId().toString();
  const tmbId = new Types.ObjectId().toString();
  const owner = { channelType: 'team' as const, teamId, tmbId };
  const context = { scope: ModelScopeEnum.team, teamId } as const;
  const draft = {
    scope: ModelScopeEnum.team,
    type: ModelTypeEnum.llm as const,
    provider: 'OpenAI',
    model: 'custom',
    name: 'Custom',
    isActive: true,
    config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
  };

  beforeEach(async () => {
    await clearAIModelCollections();
    clearTeamModelCatalogCache();
  });

  describe('team model mutations', () => {
    it('retains deleted team metadata within the owning team', async () => {
      const { modelId } = await createModel({ ...owner, modelData: draft });
      await deleteModels({ ...owner, modelIds: [modelId] });
      await expect(findDeletedModelSummaries({ modelIds: [modelId], teamId })).resolves.toEqual([
        expect.objectContaining({ _id: modelId, scope: ModelScopeEnum.team })
      ]);
      await expect(
        findDeletedModelSummaries({ modelIds: [modelId], teamId: String(new Types.ObjectId()) })
      ).resolves.toEqual([]);
    });

    it('binds trusted ownership and increments only the team catalog revision', async () => {
      const result = await createModel({
        ...owner,
        modelData: { ...draft, teamId: new Types.ObjectId().toString() }
      });
      expect(await findAIModelDocById(result.modelId)).toMatchObject({ teamId, tmbId });
      expect(await injectRepo(AIModelCatalogRepoToken).readRevision({ scope: context })).toBe(1);
      expect(
        await injectRepo(AIModelCatalogRepoToken).readRevision({
          scope: { scope: ModelScopeEnum.system }
        })
      ).toBe(0);
    });
    it('validates, persists and clears team custom endpoints across create, update and template install', async () => {
      const unsafeUrl = 'http://169.254.169.254/latest/meta-data';
      await expect(
        createModel({ ...owner, modelData: { ...draft, requestUrl: unsafeUrl } })
      ).rejects.toThrow('requestUrl');

      const templateModule = await import('@fastgpt/service/core/ai/model/template');
      const templateSpy = vi
        .spyOn(templateModule, 'refreshModelTemplates')
        .mockResolvedValue([{ ...draft, requestUrl: unsafeUrl }]);
      try {
        await expect(
          createModelsFromTemplates({
            ...owner,
            templates: [{ model: draft.model, type: draft.type }]
          })
        ).rejects.toThrow('requestUrl');
      } finally {
        templateSpy.mockRestore();
      }
      expect(await countAIModelDocs()).toBe(0);

      const created = await createModel({
        ...owner,
        modelData: {
          ...draft,
          requestUrl: 'https://93.184.216.34/v1',
          requestAuth: 'sk-team'
        }
      });
      expect(await findAIModelDocById(created.modelId)).toMatchObject({
        requestUrl: 'https://93.184.216.34/v1',
        requestAuth: 'sk-team'
      });

      await expect(
        updateModel({
          ...owner,
          modelId: created.modelId,
          modelData: { ...draft, requestUrl: unsafeUrl }
        })
      ).rejects.toThrow('requestUrl');

      await updateModel({
        ...owner,
        modelId: created.modelId,
        modelData: { ...draft, requestUrl: '', requestAuth: '' }
      });
      const stored = await findAIModelDocById(created.modelId);
      expect(stored?.requestUrl).toBeUndefined();
      expect(stored?.requestAuth).toBeUndefined();
    });
    it('only validates missing templates when binding already installed team models', async () => {
      const installed = await createModel({ ...owner, modelData: draft });
      const second = { ...draft, model: 'second' };
      const templateModule = await import('@fastgpt/service/core/ai/model/template');
      const templateSpy = vi
        .spyOn(templateModule, 'refreshModelTemplates')
        .mockResolvedValue([
          { ...draft, requestUrl: 'http://169.254.169.254/latest/meta-data' },
          second
        ]);
      try {
        const result = await createModelsFromTemplates({
          ...owner,
          templates: [draft, second].map(({ model, type }) => ({ model, type })),
          channelIds: [1]
        });
        expect(result.models.map(({ model }) => model)).toEqual(['second']);
        expect(proxy.append).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            models: ['custom', 'second'],
            channelIds: [1],
            channelType: 'team',
            tmbId
          })
        );
        expect((await findAIModelDocById(installed.modelId))?.requestUrl).toBeUndefined();
      } finally {
        templateSpy.mockRestore();
      }
    });
    it('keeps team model order isolated to the owning member', async () => {
      const ownFirst = await createModel({ ...owner, modelData: draft });
      const ownSecond = await createModel({
        ...owner,
        modelData: { ...draft, model: 'second' }
      });
      const otherTmbId = new Types.ObjectId().toString();
      const other = await createModel({
        ...owner,
        tmbId: otherTmbId,
        modelData: { ...draft, model: 'other' }
      });

      await updateModelOrder({
        ...owner,
        modelIds: [ownFirst.modelId, ownSecond.modelId]
      });

      await expect(
        findAIModelDocs(
          { scope: ModelScopeEnum.team, tmbId: owner.tmbId },
          { sort: { sortOrder: 1 } }
        )
      ).resolves.toMatchObject([
        { model: 'custom', sortOrder: 1 },
        { model: 'second', sortOrder: 2 }
      ]);
      const otherModel = await findAIModelDocById(other.modelId);
      expect(otherModel).toMatchObject({ model: 'other', sortOrder: 0 });
      await expect(
        updateModelOrder({
          ...owner,
          modelIds: [ownSecond.modelId, other.modelId]
        })
      ).rejects.toThrow('modelUnExist');
    });

    it('rolls back a batch that includes another member model', async () => {
      const own = await createModel({ ...owner, modelData: draft });
      const other = await createModel({
        ...owner,
        tmbId: new Types.ObjectId().toString(),
        modelData: draft
      });
      await expect(
        updateModelStatus({
          modelIds: [own.modelId, other.modelId],
          isActive: false,
          channelType: 'team',
          teamId,
          tmbId
        })
      ).rejects.toThrow('modelUnExist');
      expect(await countAIModelDocs({ isActive: true })).toBe(2);
      expect(await injectRepo(AIModelCatalogRepoToken).readRevision({ scope: context })).toBe(2);
    });
    it('rejects type changes and duplicate names without committing revisions', async () => {
      const a = await createModel({ ...owner, modelData: draft });
      await createModel({ ...owner, modelData: { ...draft, model: 'other' } });
      await expect(
        updateModel({ ...owner, modelId: a.modelId, modelData: { ...draft, model: 'other' } })
      ).rejects.toThrow('modelAlreadyExists');
      await expect(
        updateModel({
          ...owner,
          modelId: a.modelId,
          modelData: { ...draft, type: ModelTypeEnum.stt, config: {} }
        })
      ).rejects.toThrow('Model type cannot be changed');
      expect(await injectRepo(AIModelCatalogRepoToken).readRevision({ scope: context })).toBe(2);
    });
    it('keeps a subsequent rename when an earlier channel request fails', async () => {
      const a = await createModel({ ...owner, modelData: draft });
      const audit = {
        userId: new Types.ObjectId().toString(),
        teamId,
        tmbId
      };
      const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      try {
        // 第一次改名 custom -> second 已落库，在渠道同步失败前并发第二轮改名 second -> third 已提交
        proxy.rename.mockImplementationOnce(async () => {
          await updateModel({
            ...owner,
            modelId: a.modelId,
            modelData: { ...draft, model: 'third' },
            audit
          });
          throw new Error('stale rename sync failed');
        });

        await updateModel({
          ...owner,
          modelId: a.modelId,
          modelData: { ...draft, model: 'second' },
          audit
        });
        const latest = await findAIModelDocById(a.modelId);
        expect(latest?.model).toBe('third');
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId,
            tmbId,
            event: AuditEventEnum.UPDATE_MODEL,
            params: { oldModel: 'second', newModel: 'third' }
          })
        );
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId,
            tmbId,
            event: AuditEventEnum.UPDATE_MODEL,
            params: { oldModel: 'custom', newModel: 'second' }
          })
        );
      } finally {
        addAuditSpy.mockRestore();
      }
    });
    it('rejects cross-team deletion even for a matching member ID', async () => {
      const a = await createModel({ ...owner, modelData: draft });
      await expect(
        deleteModels({ ...owner, teamId: new Types.ObjectId().toString(), modelIds: [a.modelId] })
      ).rejects.toThrow('modelUnExist');
      expect(await countAIModelDocs({ deleteTime: null })).toBe(1);
    });

    it('canonicalizes uppercase modelId in updateModel rename sync, audit log, status update, and deleteModels', async () => {
      const a = await createModel({ ...owner, modelData: draft });
      const audit = {
        userId: new Types.ObjectId().toString(),
        teamId,
        tmbId
      };
      const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      proxy.rename.mockClear();
      try {
        const renameResult = await updateModel({
          ...owner,
          modelId: a.modelId.toUpperCase(),
          modelData: { ...draft, model: 'upper-renamed' },
          audit
        });
        expect(renameResult).toEqual({
          modelId: a.modelId,
          oldModel: 'custom',
          newModel: 'upper-renamed'
        });
        expect(proxy.rename).toHaveBeenCalledTimes(1);
        const renameCall = proxy.rename.mock.calls[0]?.[0] as
          | { canWrite?: () => Promise<boolean>; oldModel?: string; newModel?: string }
          | undefined;
        expect(renameCall?.oldModel).toBe('custom');
        expect(renameCall?.newModel).toBe('upper-renamed');
        await expect(renameCall?.canWrite?.()).resolves.toBe(true);
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId,
            tmbId,
            event: AuditEventEnum.UPDATE_MODEL,
            resources: [expect.objectContaining({ id: a.modelId })],
            params: { oldModel: 'custom', newModel: 'upper-renamed' }
          })
        );

        await updateModel({
          ...owner,
          modelId: a.modelId.toUpperCase(),
          modelData: { ...draft, model: 'upper-renamed-twice' }
        });
        await expect(renameCall?.canWrite?.()).resolves.toBe(false);

        await updateModelStatus({
          ...owner,
          modelIds: [a.modelId, a.modelId.toUpperCase()],
          isActive: false
        });
        expect(await findAIModelDocById(a.modelId)).toMatchObject({ isActive: false });

        const deletedNames = await deleteModels({
          ...owner,
          modelIds: [a.modelId, a.modelId.toUpperCase()]
        });
        expect(deletedNames).toEqual(['upper-renamed-twice']);
        expect(await countAIModelDocs({ _id: a.modelId, deleteTime: null })).toBe(0);
      } finally {
        addAuditSpy.mockRestore();
      }
    });

    it('normalizes uppercase teamId and tmbId for model issue scan delivery and channel write lock', async () => {
      const a = await createModel({ ...owner, modelData: draft });
      const deliverSpy = vi
        .spyOn(modelIssueScanMQService, 'deliverPending')
        .mockResolvedValue(undefined);
      const leaseSpy = vi
        .spyOn(LeaseCache.prototype, 'withConcurrency')
        .mockImplementation(async ({ fn }) =>
          fn({ signal: new AbortController().signal, assertValid: () => {} })
        );
      proxy.rename.mockClear();

      try {
        await updateModel({
          channelType: 'team',
          teamId: teamId.toUpperCase(),
          tmbId: tmbId.toUpperCase(),
          modelId: a.modelId.toUpperCase(),
          modelData: { ...draft, model: 'upper-owner-renamed' }
        });
        expect(proxy.rename).toHaveBeenCalledWith(
          expect.objectContaining({
            channelType: 'team',
            tmbId
          })
        );

        await updateModelStatus({
          channelType: 'team',
          teamId: teamId.toUpperCase(),
          tmbId: tmbId.toUpperCase(),
          modelIds: [a.modelId.toUpperCase()],
          isActive: false
        });
        expect(deliverSpy).toHaveBeenCalledWith(
          { scope: ModelScopeEnum.team, teamId },
          expect.anything()
        );

        await withChannelWriteLock({
          channelId: 7,
          channelType: 'team',
          tmbId: tmbId.toUpperCase(),
          fn: async () => 'ok'
        });
        expect(leaseSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            key: `model-channel-write:team:${tmbId}:7`
          })
        );
      } finally {
        deliverSpy.mockRestore();
        leaseSpy.mockRestore();
      }
    });

    it('enforces resource.teamModel.maxModelsPerMember per member across manual and template creation without limiting system models', async () => {
      getTestInstanceConfig().resource.teamModel.maxModelsPerMember = 2;

      await createModel({ ...owner, modelData: { ...draft, model: 'm-1' } });
      await createModel({ ...owner, modelData: { ...draft, model: 'm-2' } });

      // 达到上限后拒绝手动新建，但另一成员与系统作用域不受影响
      await expect(
        createModel({ ...owner, modelData: { ...draft, model: 'm-3' } })
      ).rejects.toThrow(ModelErrEnum.teamModelLimitExceeded);
      await expect(
        createModel({
          ...owner,
          tmbId: new Types.ObjectId().toString(),
          modelData: { ...draft, model: 'other-member-1' }
        })
      ).resolves.toMatchObject({ modelId: expect.any(String) });
      await expect(
        createModel({
          channelType: 'system',
          modelData: { ...draft, scope: ModelScopeEnum.system, model: 'sys-unlimited' }
        })
      ).resolves.toMatchObject({ modelId: expect.any(String) });

      // 模板安装：若全部缺失项合计超出上限则整批原子拒绝；已安装项只绑定渠道不占新配额
      const templateModule = await import('@fastgpt/service/core/ai/model/template');
      const m1Tpl = { ...draft, model: 'm-1' };
      const m3Tpl = { ...draft, model: 'm-3' };
      const m4Tpl = { ...draft, model: 'm-4' };
      const templateSpy = vi
        .spyOn(templateModule, 'refreshModelTemplates')
        .mockResolvedValue([m1Tpl, m3Tpl, m4Tpl]);
      try {
        // 已安装项不触发配额超限
        const existingOnly = await createModelsFromTemplates({
          ...owner,
          templates: [{ type: m1Tpl.type, model: m1Tpl.model }]
        });
        expect(existingOnly.models).toEqual([]);

        // 提高上限到 3，提交 2 个新模板（2 + 2 = 4 > 3）应整批原子拒绝，不落库任何 1 条
        getTestInstanceConfig().resource.teamModel.maxModelsPerMember = 3;
        await expect(
          createModelsFromTemplates({
            ...owner,
            templates: [
              { type: m3Tpl.type, model: m3Tpl.model },
              { type: m4Tpl.type, model: m4Tpl.model }
            ]
          })
        ).rejects.toThrow(ModelErrEnum.teamModelLimitExceeded);
        expect(await countAIModelDocs({ scope: ModelScopeEnum.team, teamId, tmbId })).toBe(2);

        // 提交 1 个已安装 + 1 个新模板（2 + 1 = 3 <= 3）应成功
        const partial = await createModelsFromTemplates({
          ...owner,
          templates: [
            { type: m1Tpl.type, model: m1Tpl.model },
            { type: m3Tpl.type, model: m3Tpl.model }
          ]
        });
        expect(partial.models.map((item) => item.model)).toEqual(['m-3']);
      } finally {
        templateSpy.mockRestore();
      }
    });
  });
});
