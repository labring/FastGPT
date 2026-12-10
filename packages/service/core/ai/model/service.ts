import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { AIModelScopeFilter } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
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
import { getLogger, LogCategories } from '../../../common/logger';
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
import {
  removeModelsFromChannels,
  syncModelNameInChannels,
  updateModelChannelBindings
} from './channel/binding';
import { deleteModelRecords } from './cleanup';
import { importSystemModels as importSystemModelRecords } from './import';
import { collectModelStatusChange, runModelTransactionWithIssueScan } from './issueScan';
import { refreshModelTemplates } from './template';
import {
  assertTeamModelRequestUrlSafe,
  getModelConfigUpdate,
  sanitizeTeamModelData
} from './utils';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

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

/** 渠道按 system / 成员分组路由；system 渠道不按成员分组，tmbId 不参与路由。 */
const getChannelScope = (owner: ModelMutationOwner) =>
  owner.channelType === 'team'
    ? { channelType: 'team' as const, tmbId: owner.tmbId }
    : { channelType: 'system' as const, tmbId: '' };

/** 提交后刷新本地目录；跨实例一致性由事务中的目录修订号负责，不再删除所有成员的权限缓存。 */
const refreshMutationCatalog = async (context: ModelCatalogScope) => {
  if (context.scope === ModelScopeEnum.team) invalidateTeamModelCatalog(context.teamId);
  else await updatedReloadSystemModel();
};

/** 原子校验归属、类型和重名并更新配置；提交后同步渠道名称，失败补偿本次数据库名称变更。 */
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
  const { revertedModelIds, failures } = await synchronizeModelRenames({
    changes: [change],
    owner
  });
  if (audit) {
    // 若渠道改名失败并已回滚 model 标识，其余已提交的字段修改仍生效，按最终落盘结果计算 diff。
    const effectiveModel = revertedModelIds.has(modelId) ? change.oldModel : change.newModel;
    const effectiveAuditDiff = diffModelUpdateAudit({
      existing: existingSnapshot,
      next: { ...persistedSnapshot, model: effectiveModel }
    });
    if (effectiveAuditDiff) {
      await writeScopedModelAudit({
        action: 'updateModel',
        channelType: owner.channelType ?? 'system',
        audit,
        model: { ...auditModel, model: effectiveModel },
        params: effectiveAuditDiff
      });
    }
  }
  rethrowModelRenameFailures(failures);
  return change;
};

/** 渠道改名失败时只补偿该次名称变化；条件更新避免覆盖之后已经成功提交的另一轮改名，返回是否实际回滚。 */
export const restoreModelName = async ({
  modelId,
  oldModel,
  newModel,
  ...owner
}: {
  modelId: string;
  oldModel: string;
  newModel: string;
} & ModelMutationOwner): Promise<boolean> => {
  const { context, filter } = getMutationScope(owner);
  const modified = await runModelTransaction(context, (tx) =>
    injectRepo(AIModelRepoToken).compareAndSetModelNameInScope({
      modelId,
      scope: filter,
      expectedModel: newModel,
      nextModel: oldModel,
      tx
    })
  );
  if (modified) {
    await refreshMutationCatalog(context);
    return true;
  }
  return false;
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
  audit,
  ...owner
}: Pick<CreateModelBody, 'modelData' | 'channelIds'> &
  ModelMutationOwner & { audit?: ModelAuditActor }) => {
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

    return aiModelRepo.create({
      data: {
        ...(context.scope === ModelScopeEnum.team ? sanitizeTeamModelData(data) : data),
        ...filter,
        sortOrder: NEW_MODEL_SORT_ORDER,
        isActive: data.isActive ?? false
      },
      tx
    });
  });
  await refreshMutationCatalog(context);
  const { boundChannelCount } = await bindCreatedModelsToChannels({
    models: [{ model: modelData.model }],
    channelIds,
    owner,
    audit
  });
  const modelId = model._id;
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

  const models =
    missing.length === 0
      ? []
      : await runModelTransaction(context, (tx) =>
          aiModelRepo.createMany({
            items: missing.map((template) => ({
              ...(context.scope === ModelScopeEnum.team
                ? sanitizeTeamModelData(template)
                : template),
              ...filter,
              sortOrder: NEW_MODEL_SORT_ORDER,
              isActive: false
            })),
            tx
          })
        );
  if (models.length > 0) await refreshMutationCatalog(context);
  const uniqueTemplateModels = Array.from(new Set(templates.map(({ model }) => model)));
  const { boundChannelCount } = await bindCreatedModelsToChannels({
    models: uniqueTemplateModels.map((modelName) => {
      const existingItem = existingByModel.get(modelName);
      return {
        model: modelName,
        // 已安装模型不计入 CREATE_MODEL，对其追加成功的渠道直接按模型更新落审计。
        ...(existingItem
          ? {
              auditModel: {
                modelId: existingItem._id,
                name: existingItem.name,
                provider: existingItem.provider
              }
            }
          : {})
      };
    }),
    channelIds,
    owner,
    audit
  });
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
  await cleanDeletedModelChannels({ models: names, owner });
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

/** 创建已提交后尽力关联渠道；逐模型保留失败诊断，统计新建模型实际绑定成功的渠道数，并为已安装模型补写绑定审计。 */
const bindCreatedModelsToChannels = async ({
  models,
  channelIds,
  owner,
  audit
}: {
  models: Array<{
    model: string;
    auditModel?: {
      modelId: string;
      name?: string;
      provider?: string;
    };
  }>;
  channelIds?: number[];
  owner: ModelMutationOwner;
  audit?: ModelAuditActor;
}): Promise<{ boundChannelCount: number }> => {
  if (!channelIds?.length) return { boundChannelCount: 0 };
  const channelScope = getChannelScope(owner);
  const boundChannelIds = new Set<number>();
  const seenModels = new Set<string>();

  for (const entry of models) {
    if (seenModels.has(entry.model)) continue;
    seenModels.add(entry.model);

    await updateModelChannelBindings({
      model: entry.model,
      addChannelIds: channelIds,
      ...channelScope,
      ...(audit && entry.auditModel ? { audit, auditModel: entry.auditModel } : {}),
      ...(audit && !entry.auditModel
        ? {
            onSettled: (result) => {
              for (const channelId of result.addedChannelIds) {
                boundChannelIds.add(channelId);
              }
            }
          }
        : {})
    }).catch((error) => {
      logger.error('Append model to channels after creation failed', {
        channelIds,
        model: entry.model,
        ...channelScope,
        error
      });
    });
  }

  return { boundChannelCount: boundChannelIds.size };
};

const rethrowModelRenameFailures = (failures: unknown[]) => {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, 'Multiple model channel renames failed');
  }
};

/** 普通编辑和 JSON 导入共用改名副作用；渠道内部回滚后补偿 Mongo 名称，返回实际回滚集合与失败列表。 */
const synchronizeModelRenames = async ({
  changes,
  owner
}: {
  changes: { modelId: string; oldModel: string; newModel: string }[];
  owner: ModelMutationOwner;
}): Promise<{ revertedModelIds: Set<string>; failures: unknown[] }> => {
  const failures: unknown[] = [];
  const revertedModelIds = new Set<string>();
  for (const change of changes) {
    if (change.oldModel === change.newModel) continue;
    try {
      await syncModelNameInChannels({ ...change, ...getChannelScope(owner) });
    } catch (error) {
      const restored = await restoreModelName({ ...change, ...owner }).catch((rollbackError) => {
        logger.error('Rollback model name after channel failure failed', {
          ...change,
          rollbackError
        });
        return false;
      });
      if (restored) {
        revertedModelIds.add(change.modelId);
      }
      failures.push(error);
    }
  }
  return { revertedModelIds, failures };
};

/** 删除已经提交，渠道清理失败只记录诊断，不能将成功删除误报为数据库失败。 */
const cleanDeletedModelChannels = async ({
  models,
  owner
}: {
  models: string[];
  owner: ModelMutationOwner;
}) => {
  if (models.length === 0) return;
  const channelScope = getChannelScope(owner);
  await removeModelsFromChannels({ models, ...channelScope }).catch((error) => {
    logger.error('Clean up channel mappings after model deletion failed', {
      ...channelScope,
      models,
      error
    });
  });
};

/** JSON 替换与普通 CRUD 共用渠道改名和删除清理，避免导入后留下过期渠道引用。 */
export const importSystemModels = async ({
  audit,
  ...props
}: Parameters<typeof importSystemModelRecords>[0] & { audit?: ModelAuditActor }) => {
  const changes = await importSystemModelRecords(props);
  const renameResult = await synchronizeModelRenames({
    changes: changes.renamedModels,
    owner: { channelType: 'system' }
  });
  await cleanDeletedModelChannels({
    models: changes.removedModels,
    owner: { channelType: 'system' }
  });
  if (audit) {
    const effectiveRenamedCount = changes.renamedModels.filter(
      (item) => !renameResult.revertedModelIds.has(item.modelId)
    ).length;
    await writeSystemModelAudit({
      audit,
      event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
      params: {
        totalCount: changes.totalCount,
        createdCount: changes.createdCount,
        updatedCount: changes.updatedCount,
        removedCount: changes.removedModels.length,
        ...(effectiveRenamedCount > 0 ? { renamedCount: effectiveRenamedCount } : {})
      }
    });
  }
  rethrowModelRenameFailures(renameResult.failures);
};
