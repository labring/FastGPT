import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { AIModelScopeFilter } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { normalizeModelPricingForSave } from '@fastgpt/global/core/ai/model/pricing';
import { normalizeModelReasoningEffortForSave } from '@fastgpt/global/core/ai/model/utils';
import { NEW_MODEL_SORT_ORDER, sortModelOrderItems } from '@fastgpt/global/core/ai/model/order';
import type {
  CreateModelBody,
  CreateModelsFromTemplatesBody,
  UpdateModelBody,
  UpdateModelOrderBody
} from '@fastgpt/global/openapi/core/ai/model/api';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  diffModelUpdateAudit,
  writeScopedModelAudit,
  writeSystemModelAudit,
  type ModelAuditActor
} from './audit';
import { invalidateTeamModelCatalog } from './catalog/cache';
import type { ModelCatalogScope } from './catalog/entity';
import { updatedReloadSystemModel } from './catalog/service';
import { incrementModelCatalogRevision, runModelTransaction } from './catalog/transaction';
import { syncCommittedModelChannels } from './channel/recovery';
import { deleteModelRecords } from './cleanup';
import { importSystemModels as importSystemModelRecords } from './import';
import { collectModelStatusChange, runModelTransactionWithIssueScan } from './issueScan';
import { refreshModelTemplates } from './template';
import {
  assertTeamModelRequestUrlSafe,
  getModelConfigUpdate,
  sanitizeTeamModelData
} from './utils';

/**
 * 写入归属，只来自鉴权身份。团队写入在类型上要求 teamId + tmbId；
 * 系统写入忽略身份字段（路由可直接透传 actor，不必按 channelType 置空）。
 */
type ModelMutationOwner =
  | { channelType?: 'system'; teamId?: string; tmbId?: string }
  | { channelType: 'team'; teamId: string; tmbId: string };

/**
 * 解析写入作用域：context 用于目录修订号，filter 同时作为所有读写查询条件。
 * 团队 filter 带上 tmbId，事务内的查询即可原子保证“只操作自己的模型”，避免鉴权与写入之间的竞态。
 */
const getMutationScope = (
  owner: ModelMutationOwner
): { context: ModelCatalogScope; filter: AIModelScopeFilter } => {
  if (owner.channelType !== 'team') {
    return {
      context: { scope: ModelScopeEnum.system },
      filter: { scope: ModelScopeEnum.system }
    };
  }
  const { teamId, tmbId } = owner;
  return {
    context: { scope: ModelScopeEnum.team, teamId },
    filter: { scope: ModelScopeEnum.team, teamId, tmbId }
  };
};

/** 提交后刷新本地目录；跨实例一致性由事务中的目录修订号负责，不再删除所有成员的权限缓存。 */
const refreshMutationCatalog = async (context: ModelCatalogScope) => {
  if (context.scope === ModelScopeEnum.team) invalidateTeamModelCatalog(context.teamId);
  else await updatedReloadSystemModel();
};

/** 原子校验归属、类型和重名并更新配置；改名与待同步的旧名称在同一事务内登记。 */
export const updateModel = async ({
  modelId,
  modelData,
  audit,
  ...owner
}: Omit<UpdateModelBody, 'channelType'> & ModelMutationOwner & { audit?: ModelAuditActor }) => {
  const { context, filter } = getMutationScope(owner);
  if (context.scope === ModelScopeEnum.team) {
    await assertTeamModelRequestUrlSafe(modelData);
  }
  const { change, existingSnapshot, persistedSnapshot, auditModel } =
    await runModelTransactionWithIssueScan(context, async (tx, revision) => {
      const aiModelRepo = injectRepo(AIModelRepoToken);
      const existing = await aiModelRepo.findByIdInScope({ modelId, scope: filter, tx });
      if (!existing) throw new UserError(ModelErrEnum.unExist);
      if (existing.type !== modelData.type) throw new UserError('Model type cannot be changed');
      const newModel = modelData.model?.trim() ?? existing.model;
      if (
        newModel !== existing.model &&
        (await aiModelRepo.existsByModelNameInScope({
          scope: filter,
          model: newModel,
          excludeModelId: modelId,
          tx
        }))
      )
        throw new UserError(ModelErrEnum.alreadyExists);
      const normalizedModelData = normalizeModelReasoningEffortForSave(
        normalizeModelPricingForSave({ ...modelData, model: newModel })
      );
      const persistedModelData =
        context.scope === ModelScopeEnum.team
          ? sanitizeTeamModelData(normalizedModelData)
          : normalizedModelData;
      const patch = getModelConfigUpdate(persistedModelData);
      const updated = await aiModelRepo.updateConfigInScope({
        modelId,
        scope: filter,
        patch,
        tx
      });
      if (updated.matchedCount !== 1) throw new UserError(ModelErrEnum.unExist);
      if (existing.model !== newModel) {
        await aiModelRepo.stageChannelChanges({
          changes: [{ modelId, model: newModel, previousModel: existing.model }],
          tx
        });
      }
      return {
        change: { modelId, oldModel: existing.model, newModel },
        issueChanges: collectModelStatusChange({
          modelId,
          modelScope: context.scope,
          revision,
          before: existing,
          after: {
            isActive: patch.set.isActive ?? existing.isActive,
            isUpcomingDeprecation: patch.set.isUpcomingDeprecation ?? existing.isUpcomingDeprecation
          }
        }),
        existingSnapshot: existing,
        persistedSnapshot: persistedModelData,
        auditModel: {
          modelId,
          name: persistedModelData.name,
          model: newModel,
          provider: persistedModelData.provider
        }
      };
    });
  await refreshMutationCatalog(context);
  if (change.oldModel !== change.newModel)
    await syncCommittedModelChannels({ modelIds: [modelId] });
  if (audit) {
    const effectiveAuditDiff = diffModelUpdateAudit({
      existing: existingSnapshot,
      next: persistedSnapshot
    });
    if (effectiveAuditDiff) {
      await writeScopedModelAudit({
        action: 'updateModel',
        channelType: owner.channelType ?? 'system',
        audit,
        model: auditModel,
        params: effectiveAuditDiff
      });
    }
  }
  return change;
};

/** 批量启停必须完整命中所属桶，否则整个事务回滚，不产生部分生效或错误修订号。 */
export const updateModelStatus = async ({
  modelIds,
  isActive,
  audit,
  ...owner
}: { modelIds: string[]; isActive: boolean; audit?: ModelAuditActor } & (
  | ModelMutationOwner
  | { teamId: string; allTeamMembers: true }
)) => {
  // 只有已完成团队 owner/root 鉴权的引用替换入口使用团队级写入。
  const { context, filter } =
    'allTeamMembers' in owner
      ? {
          context: { scope: ModelScopeEnum.team, teamId: owner.teamId } satisfies ModelCatalogScope,
          filter: { scope: ModelScopeEnum.team, teamId: owner.teamId } satisfies AIModelScopeFilter
        }
      : getMutationScope(owner);
  const { changedModels } = await runModelTransactionWithIssueScan(
    context,
    async (tx, revision) => {
      const aiModelRepo = injectRepo(AIModelRepoToken);
      const existing = await aiModelRepo.listStatusSummariesByIdsInScope({
        modelIds,
        scope: filter,
        tx
      });
      const result = await aiModelRepo.updateActiveStatusByIdsInScope({
        modelIds,
        scope: filter,
        isActive,
        tx
      });
      if (result.matchedCount !== new Set(modelIds).size) throw new UserError(ModelErrEnum.unExist);
      return {
        changedModels: existing.filter((item) => Boolean(item.isActive) !== isActive),
        issueChanges: existing.flatMap((record) =>
          collectModelStatusChange({
            modelId: record._id,
            modelScope: context.scope,
            revision,
            before: record,
            after: { isActive, isUpcomingDeprecation: record.isUpcomingDeprecation }
          })
        )
      };
    }
  );
  await refreshMutationCatalog(context);
  if (audit && changedModels.length > 0) {
    await writeScopedModelAudit({
      action: 'updateModelStatus',
      channelType: 'allTeamMembers' in owner ? 'team' : (owner.channelType ?? 'system'),
      audit,
      models: changedModels.map((item) => ({
        modelId: item._id,
        name: item.name,
        model: item.model,
        provider: item.provider
      })),
      params: {
        isActive: isActive ? 'true' : 'false',
        ...(changedModels.length > 1 ? { count: String(changedModels.length) } : {})
      }
    });
  }
};

/** 在一个目录事务中按客户端提交的完整顺序写入连续的 1-based rank。 */
export const updateModelOrder = async ({
  modelIds,
  audit,
  ...owner
}: Omit<UpdateModelOrderBody, 'channelType'> &
  ModelMutationOwner & { audit?: ModelAuditActor }) => {
  const { context, filter } = getMutationScope(owner);
  const changed = await runInTransaction(
    async (tx) => {
      const aiModelRepo = injectRepo(AIModelRepoToken);
      // 读取完整作用域列表；旧数据缺失或重复 rank 时，先按历史稳定顺序构造当前列表。
      const modelDocuments = await aiModelRepo.listSortOrdersInScope({ scope: filter, tx });
      const currentIds = sortModelOrderItems(
        modelDocuments.map(({ _id, sortOrder }) => ({ modelId: _id, sortOrder }))
      ).map(({ modelId }) => modelId);
      const currentIdSet = new Set(currentIds);
      if (
        modelIds.length !== currentIds.length ||
        new Set(modelIds).size !== modelIds.length ||
        modelIds.some((modelId) => !currentIdSet.has(modelId))
      ) {
        throw new UserError(ModelErrEnum.unExist);
      }

      const modelById = new Map(modelDocuments.map(({ _id, sortOrder }) => [_id, { sortOrder }]));
      const updates = modelIds.flatMap((modelId, index) => {
        const sortOrder = index + 1;
        if (modelById.get(modelId)?.sortOrder === sortOrder) return [];
        return [{ modelId, sortOrder }];
      });
      if (updates.length === 0) return false;

      // 先写目录 revision 作为同作用域并发栅栏，再与完整 rank 更新一起提交。
      await incrementModelCatalogRevision({ scope: context, tx });
      await aiModelRepo.bulkUpdateSortOrdersInScope({ scope: filter, items: updates, tx });
      return true;
    },
    {
      repos: [AIModelCatalogRepoToken, AIModelRepoToken],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );

  if (changed) {
    await refreshMutationCatalog(context);
    if (audit) {
      await writeScopedModelAudit({
        action: 'updateModelOrder',
        channelType: owner.channelType ?? 'system',
        audit
      });
    }
  }
};

/**
 * 创建时覆盖归属、忽略入参 rank 并将新建模型写入置顶位 `0`；
 * 手动排序固定使用 `1..N`，因此新建模型无需修改存量记录即可排在首位，多个 `0` 之间沿用快照原有的 `_id: -1` 顺序。
 */
export const createModel = async ({
  modelData,
  channelIds,
  importChannelId,
  audit,
  ...owner
}: Pick<CreateModelBody, 'modelData' | 'channelIds'> &
  ModelMutationOwner & { audit?: ModelAuditActor; importChannelId?: number }) => {
  const { context, filter } = getMutationScope(owner);
  if (context.scope === ModelScopeEnum.team) {
    await assertTeamModelRequestUrlSafe(modelData);
  }
  const {
    tmbId: _tmbId,
    teamId: _teamId,
    scope: _scope,
    sortOrder: _sortOrder,
    ...data
  } = normalizeModelReasoningEffortForSave(normalizeModelPricingForSave(modelData));
  const model = await runModelTransaction(context, async (tx) => {
    const aiModelRepo = injectRepo(AIModelRepoToken);
    if (await aiModelRepo.existsByModelNameInScope({ scope: filter, model: data.model, tx })) {
      throw new UserError(ModelErrEnum.alreadyExists);
    }

    const created = await aiModelRepo.create({
      data: {
        ...(context.scope === ModelScopeEnum.team ? sanitizeTeamModelData(data) : data),
        ...filter,
        sortOrder: NEW_MODEL_SORT_ORDER,
        isActive: data.isActive ?? false
      },
      tx
    });
    if (channelIds?.length || importChannelId) {
      await aiModelRepo.stageChannelChanges({
        changes: [{ modelId: created._id, model: created.model }],
        channelIds,
        importChannelId,
        tx
      });
    }
    return created;
  });
  await refreshMutationCatalog(context);
  const modelId = model._id;
  // 从渠道导入时由调用方合并同一渠道的写入。
  const { boundChannelCount } = channelIds?.length
    ? await syncCommittedModelChannels({ modelIds: [modelId] })
    : { boundChannelCount: 0 };
  if (audit) {
    await writeScopedModelAudit({
      action: 'createModel',
      channelType: owner.channelType ?? 'system',
      audit,
      models: [
        {
          modelId,
          name: data.name,
          model: data.model,
          provider: data.provider
        }
      ],
      params: {
        model: data.model,
        modelType: data.type,
        provider: data.provider,
        source: 'manual',
        ...(boundChannelCount > 0 ? { channelCount: String(boundChannelCount) } : {})
      }
    });
  }
  return { modelId };
};

/** 从最新模板创建缺失的停用实例并置顶；重复提交不会覆盖已安装模型或无意义地增加目录版本。 */
export const createModelsFromTemplates = async ({
  templates,
  channelIds,
  audit,
  ...owner
}: Omit<CreateModelsFromTemplatesBody, 'channelType'> &
  ModelMutationOwner & { audit?: ModelAuditActor }) => {
  const { context, filter } = getMutationScope(owner);
  const latestTemplates = await refreshModelTemplates();
  const templateMap = new Map(
    latestTemplates.map((template) => [`${template.type}:${template.model}`, template])
  );
  const selected = Array.from(
    new Map(
      templates.map((reference) => {
        const key = `${reference.type}:${reference.model}`;
        const template = templateMap.get(key);
        if (!template) throw new UserError(`Model template no longer exists: ${key}`);
        // 模板只提供模型配置，不继承模板携带的 rank。
        const { sortOrder: _sortOrder, ...modelData } = normalizeModelReasoningEffortForSave(
          normalizeModelPricingForSave(template)
        );
        return [template.model, modelData] as const;
      })
    ).values()
  );
  const aiModelRepo = injectRepo(AIModelRepoToken);
  const existing = await aiModelRepo.listSummariesByModelNamesInScope({
    scope: filter,
    models: selected.map(({ model }) => model)
  });
  const existingByModel = new Map(existing.map((item) => [item.model, item]));
  const missing = selected.filter(({ model }) => !existingByModel.has(model));
  // 已安装模型只追加渠道，不写入模板配置，因此仅校验实际待新建的端点。
  if (context.scope === ModelScopeEnum.team) {
    await Promise.all(missing.map((template) => assertTeamModelRequestUrlSafe(template)));
  }

  const stageBindings = async (items: { _id: string; model: string }[], tx: DbSession) => {
    if (!channelIds?.length) return;
    await aiModelRepo.stageChannelChanges({
      changes: items.map((item) => ({
        modelId: item._id,
        model: item.model,
        bindingActor: existingByModel.has(item.model) ? audit : undefined
      })),
      channelIds,
      tx
    });
  };
  // 仅为已安装模型追加渠道时保持原目录版本，避免触发无关的全量重载。
  const models = missing.length
    ? await runModelTransaction(context, async (tx) => {
        const created = await aiModelRepo.createMany({
          items: missing.map((template) => ({
            ...(context.scope === ModelScopeEnum.team ? sanitizeTeamModelData(template) : template),
            ...filter,
            sortOrder: NEW_MODEL_SORT_ORDER,
            isActive: false
          })),
          tx
        });
        await stageBindings([...existing, ...created], tx);
        return created;
      })
    : [];
  if (!missing.length && channelIds?.length) {
    await runInTransaction((tx) => stageBindings(existing, tx), {
      repos: [AIModelRepoToken],
      writeDurability: 'majority'
    });
  }
  if (models.length > 0) await refreshMutationCatalog(context);
  const { boundChannelCount } = channelIds?.length
    ? await syncCommittedModelChannels({
        modelIds: [...existing, ...models].map((item) => item._id)
      })
    : { boundChannelCount: 0 };
  if (audit && models.length > 0) {
    await writeScopedModelAudit({
      action: 'createModel',
      channelType: owner.channelType ?? 'system',
      audit,
      models: models.map((item) => ({
        modelId: item._id,
        name: item.name,
        model: item.model,
        provider: item.provider
      })),
      params: {
        ...(models.length === 1
          ? {
              model: models[0].model,
              modelType: missing[0].type,
              provider: models[0].provider
            }
          : { count: String(models.length) }),
        source: 'template',
        ...(boundChannelCount > 0 ? { channelCount: String(boundChannelCount) } : {})
      }
    });
  }
  return {
    models: models.map((model, index) => ({
      modelId: model._id,
      type: missing[index].type,
      model: model.model
    }))
  };
};

/** 同一事务软删除模型并清理 ACL 与探测记录；提交后清理渠道引用。 */
export const deleteModels = async ({
  modelIds,
  audit,
  ...owner
}: { modelIds: string[]; audit?: ModelAuditActor } & ModelMutationOwner): Promise<string[]> => {
  const { context, filter } = getMutationScope(owner);
  const { models } = await runModelTransactionWithIssueScan(context, async (tx, revision) => {
    const records = await injectRepo(AIModelRepoToken).listStatusSummariesByIdsInScope({
      modelIds,
      scope: filter,
      tx
    });
    if (records.length !== new Set(modelIds).size) throw new UserError(ModelErrEnum.unExist);
    await deleteModelRecords(modelIds, tx);
    return {
      models: records,
      issueChanges: records.flatMap((record) =>
        collectModelStatusChange({
          modelId: record._id,
          modelScope: context.scope,
          revision,
          before: record,
          after: null
        })
      )
    };
  });
  await refreshMutationCatalog(context);
  const names = models.map(({ model }) => model);
  await syncCommittedModelChannels({ modelIds });
  if (audit && models.length > 0) {
    await writeScopedModelAudit({
      action: 'deleteModel',
      channelType: owner.channelType ?? 'system',
      audit,
      models: models.map((item) => ({
        modelId: item._id,
        name: item.name,
        model: item.model,
        provider: item.provider
      })),
      params: {
        modelIds: models.map((item) => item._id)
      }
    });
  }
  return names;
};

/** JSON 替换和普通模型操作在事务内登记相同的增量，提交后尽快同步。 */
export const importSystemModels = async ({
  audit,
  ...props
}: Parameters<typeof importSystemModelRecords>[0] & { audit?: ModelAuditActor }) => {
  const changes = await importSystemModelRecords(props);
  const modelIds = [
    ...changes.renamedModels.map((item) => item.modelId),
    ...changes.removedModelIds
  ];
  if (modelIds.length) await syncCommittedModelChannels({ modelIds });
  if (audit) {
    await writeSystemModelAudit({
      audit,
      event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
      params: {
        totalCount: changes.totalCount,
        createdCount: changes.createdCount,
        updatedCount: changes.updatedCount,
        removedCount: changes.removedModelIds.length,
        ...(changes.renamedModels.length > 0 ? { renamedCount: changes.renamedModels.length } : {})
      }
    });
  }
};
