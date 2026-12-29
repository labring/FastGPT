import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type {
  AIModelScopeFilter,
  AIModelSummaryDTO
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { normalizeModelPricingForSave } from '@fastgpt/global/core/ai/model/pricing';
import { normalizeModelReasoningEffortForSave } from '@fastgpt/global/core/ai/model/utils';
import { NEW_MODEL_SORT_ORDER, sortModelOrderItems } from '@fastgpt/global/core/ai/model/order';
import type {
  ParsedCreateModelBody,
  CreateModelsFromTemplatesBody,
  ParsedUpdateModelBody,
  UpdateModelOrderBody
} from '@fastgpt/global/openapi/core/ai/model/api';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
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
import { getLogger, LogCategories } from '../../../common/logger';
import {
  appendModelsToChannels,
  syncModelNameInChannels,
  removeModelsFromChannels
} from './channel/binding';
import { deleteModelRecords } from './cleanup';
import { getSystemModelDeprecationUpdate, scheduleModelDeprecation } from './deprecation';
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
  const teamId = normalizeEntityId(String(owner.teamId));
  const tmbId = normalizeEntityId(String(owner.tmbId));
  return {
    context: { scope: ModelScopeEnum.team, teamId },
    filter: { scope: ModelScopeEnum.team, teamId, tmbId }
  };
};

/** 渠道按 system / 成员分组路由；system 渠道不按成员分组，tmbId 不参与路由。 */
const getChannelScope = (owner: ModelMutationOwner) =>
  owner.channelType === 'team'
    ? { channelType: 'team' as const, tmbId: normalizeEntityId(String(owner.tmbId)) }
    : { channelType: 'system' as const, tmbId: '' };

/** 团队模型创建配额校验：仅限制团队作用域的成员模型总量，系统模型不受此限额约束。 */
const assertTeamModelQuota = ({
  existingCount,
  addCount
}: {
  existingCount: number;
  addCount: number;
}) => {
  const maxModelsPerMember = getSystemInstanceConfig().resource.teamModel.maxModelsPerMember;
  if (existingCount + addCount > maxModelsPerMember) {
    throw new UserError(ModelErrEnum.teamModelLimitExceeded);
  }
};

/** 提交后刷新本地目录；跨实例一致性由事务中的目录修订号负责，不再删除所有成员的权限缓存。 */
const refreshMutationCatalog = async (context: ModelCatalogScope) => {
  if (context.scope === ModelScopeEnum.team) invalidateTeamModelCatalog(context.teamId);
  else await updatedReloadSystemModel();
};

/** 原子校验归属、类型和重名并更新配置；改名仅在事务提交后尝试同步一次。 */
export const updateModel = async ({
  modelId,
  modelData,
  audit,
  ...owner
}: Omit<ParsedUpdateModelBody, 'channelType'> &
  ModelMutationOwner & { audit?: ModelAuditActor }) => {
  const { context, filter } = getMutationScope(owner);
  if (context.scope === ModelScopeEnum.team) {
    await assertTeamModelRequestUrlSafe(modelData);
  }
  const { change, existingSnapshot, persistedSnapshot, auditModel } =
    await runModelTransactionWithIssueScan(context, async (tx, revision) => {
      const aiModelRepo = injectRepo(AIModelRepoToken);
      const existing = await aiModelRepo.findByIdInScope({ modelId, scope: filter, tx });
      if (!existing) throw new UserError(ModelErrEnum.unExist);
      const canonicalModelId = existing._id;
      if (existing.type !== modelData.type) throw new UserError('Model type cannot be changed');
      const newModel = modelData.model?.trim() ?? existing.model;
      if (
        newModel !== existing.model &&
        (await aiModelRepo.existsByModelNameInScope({
          scope: filter,
          model: newModel,
          excludeModelId: canonicalModelId,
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
          : {
              ...normalizedModelData,
              ...getSystemModelDeprecationUpdate({
                existing,
                plannedDeprecationAt: normalizedModelData.plannedDeprecationAt,
                isActive: normalizedModelData.isActive
              })
            };
      const patch = getModelConfigUpdate(persistedModelData);
      const updated = await aiModelRepo.updateConfigInScope({
        modelId: canonicalModelId,
        scope: filter,
        patch,
        tx
      });
      if (updated.matchedCount !== 1) throw new UserError(ModelErrEnum.unExist);
      const after = {
        isActive: patch.set.isActive ?? existing.isActive,
        isUpcomingDeprecation: patch.set.isUpcomingDeprecation ?? existing.isUpcomingDeprecation,
        plannedDeprecationAt: patch.set.plannedDeprecationAt
      };
      if (context.scope === ModelScopeEnum.system) {
        tx.afterCommit(() =>
          scheduleModelDeprecation({ modelId: canonicalModelId, before: existing, after })
        );
      }
      return {
        change: { modelId: canonicalModelId, oldModel: existing.model, newModel },
        issueChanges: collectModelStatusChange({
          modelId: canonicalModelId,
          modelScope: context.scope,
          revision,
          before: existing,
          after
        }),
        existingSnapshot: existing,
        persistedSnapshot: persistedModelData,
        auditModel: {
          modelId: canonicalModelId,
          name: persistedModelData.name,
          model: newModel,
          provider: persistedModelData.provider
        }
      };
    });
  await refreshMutationCatalog(context);
  if (change.oldModel !== change.newModel) {
    await syncCommittedRename(change, owner);
  }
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
      ? (() => {
          const teamId = normalizeEntityId(String(owner.teamId));
          return {
            context: { scope: ModelScopeEnum.team, teamId } satisfies ModelCatalogScope,
            filter: { scope: ModelScopeEnum.team, teamId } satisfies AIModelScopeFilter
          };
        })()
      : getMutationScope(owner);
  const { changedModels } = await runModelTransactionWithIssueScan(
    context,
    async (tx, revision) => {
      const aiModelRepo = injectRepo(AIModelRepoToken);
      const normalizedModelIds = [...new Set(modelIds.map(normalizeEntityId))];
      const existing = await aiModelRepo.listStatusSummariesByIdsInScope({
        modelIds: normalizedModelIds,
        scope: filter,
        tx
      });
      if (existing.length !== normalizedModelIds.length) {
        throw new UserError(ModelErrEnum.unExist);
      }
      // 有排期的系统模型按各自下架日期计算新状态，其他模型仍走原有批量启停。
      const plainIds = [];
      const scheduled = [];
      const issueChanges = [];
      for (const record of existing) {
        const modelId = record._id;
        let isUpcomingDeprecation = record.isUpcomingDeprecation;
        if (context.scope === ModelScopeEnum.system && record.plannedDeprecationAt) {
          const after = {
            isActive,
            ...getSystemModelDeprecationUpdate({ existing: record, isActive })
          };
          isUpcomingDeprecation = after.isUpcomingDeprecation ?? isUpcomingDeprecation;
          scheduled.push({ kind: 'updateExisting' as const, modelId, patch: { set: after } });
          tx.afterCommit(() => scheduleModelDeprecation({ modelId, before: record, after }));
        } else {
          plainIds.push(modelId);
        }
        issueChanges.push(
          ...collectModelStatusChange({
            modelId,
            modelScope: context.scope,
            revision,
            before: record,
            after: { isActive, isUpcomingDeprecation }
          })
        );
      }
      if (plainIds.length) {
        const result = await aiModelRepo.updateActiveStatusByIdsInScope({
          modelIds: plainIds,
          scope: filter,
          isActive,
          tx
        });
        if (result.matchedCount !== plainIds.length) throw new UserError(ModelErrEnum.unExist);
      }
      if (scheduled.length) {
        await aiModelRepo.bulkSyncSystemModels({ operations: scheduled, tx });
      }
      return {
        changedModels: existing.filter((item) => Boolean(item.isActive) !== isActive),
        issueChanges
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
      ).map(({ modelId }) => normalizeEntityId(modelId));
      const currentIdSet = new Set(currentIds);
      const normalizedModelIds = modelIds.map(normalizeEntityId);
      if (
        normalizedModelIds.length !== currentIds.length ||
        new Set(normalizedModelIds).size !== normalizedModelIds.length ||
        normalizedModelIds.some((modelId) => !currentIdSet.has(modelId))
      ) {
        throw new UserError(ModelErrEnum.unExist);
      }

      const modelById = new Map(
        modelDocuments.map(({ _id, sortOrder }) => [normalizeEntityId(_id), { sortOrder }])
      );
      const updates = normalizedModelIds.flatMap((modelId, index) => {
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
}: Pick<ParsedCreateModelBody, 'modelData' | 'channelIds'> &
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
    if (context.scope === ModelScopeEnum.team) {
      const existingCount = (await aiModelRepo.listSortOrdersInScope({ scope: filter, tx })).length;
      assertTeamModelQuota({ existingCount, addCount: 1 });
    }

    const created = await aiModelRepo.create({
      data: {
        ...(context.scope === ModelScopeEnum.team
          ? sanitizeTeamModelData(data)
          : {
              ...data,
              ...getSystemModelDeprecationUpdate({
                plannedDeprecationAt: data.plannedDeprecationAt,
                isActive: data.isActive
              })
            }),
        ...filter,
        sortOrder: NEW_MODEL_SORT_ORDER,
        isActive: data.isActive ?? false
      },
      tx
    });
    if (context.scope === ModelScopeEnum.system) {
      tx.afterCommit(() => scheduleModelDeprecation({ modelId: created._id, after: created }));
    }
    return created;
  });
  await refreshMutationCatalog(context);
  const modelId = model._id;
  const boundChannelCount = await bindCreatedModels({
    models: [model],
    channelIds,
    owner
  });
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
        // 模板只提供模型配置，展示顺序与下架计划由本地管理员维护。
        const {
          sortOrder: _sortOrder,
          plannedDeprecationAt: _date,
          isUpcomingDeprecation: _warn,
          ...modelData
        } = normalizeModelReasoningEffortForSave(normalizeModelPricingForSave(template));
        return [template.model, modelData] as const;
      })
    ).values()
  );
  const aiModelRepo = injectRepo(AIModelRepoToken);
  const precheckExisting = await aiModelRepo.listSummariesByModelNamesInScope({
    scope: filter,
    models: selected.map(({ model }) => model)
  });
  const precheckExistingSet = new Set(precheckExisting.map((item) => item.model));
  const candidateMissing = selected.filter(({ model }) => !precheckExistingSet.has(model));
  // 已安装模型只追加渠道，不写入模板配置，因此仅校验并仅允许事务内创建 candidateMissing 中的端点（URL 校验含 DNS 探测，留在事务外执行）。
  if (context.scope === ModelScopeEnum.team && candidateMissing.length > 0) {
    await Promise.all(candidateMissing.map((template) => assertTeamModelRequestUrlSafe(template)));
  }

  const { models, existingByModel, insertedTemplates } =
    candidateMissing.length === 0
      ? {
          models: [],
          existingByModel: new Map(precheckExisting.map((item) => [item.model, item])),
          insertedTemplates: [] as typeof selected
        }
      : await runModelTransaction(context, async (tx) => {
          // 事务内重新读取已安装项与总量，防止并发模板安装绕过成员模型上限；仅插入已校验的 candidateMissing，不修改外部变量保持可重放。
          const txExisting = await aiModelRepo.listSummariesByModelNamesInScope({
            scope: filter,
            models: selected.map(({ model }) => model),
            tx
          });
          const txExistingMap = new Map(txExisting.map((item) => [item.model, item]));
          const txMissing = candidateMissing.filter(({ model }) => !txExistingMap.has(model));
          if (txMissing.length === 0) {
            return {
              models: [],
              existingByModel: txExistingMap,
              insertedTemplates: [] as typeof selected
            };
          }

          if (context.scope === ModelScopeEnum.team) {
            const existingCount = (await aiModelRepo.listSortOrdersInScope({ scope: filter, tx }))
              .length;
            assertTeamModelQuota({ existingCount, addCount: txMissing.length });
          }

          const createdModels = await aiModelRepo.createMany({
            items: txMissing.map((template) => ({
              ...(context.scope === ModelScopeEnum.team
                ? sanitizeTeamModelData(template)
                : template),
              ...filter,
              sortOrder: NEW_MODEL_SORT_ORDER,
              isActive: false
            })),
            tx
          });
          return {
            models: createdModels,
            existingByModel: txExistingMap,
            insertedTemplates: txMissing
          };
        });
  if (models.length > 0) await refreshMutationCatalog(context);
  const boundChannelCount = await bindCreatedModels({
    models: [...existingByModel.values(), ...models],
    existing: existingByModel,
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
              modelType: insertedTemplates[0].type,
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
      type: insertedTemplates[index].type,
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
    const normalizedModelIds = [...new Set(modelIds.map(normalizeEntityId))];
    const records = await injectRepo(AIModelRepoToken).listStatusSummariesByIdsInScope({
      modelIds: normalizedModelIds,
      scope: filter,
      tx
    });
    if (records.length !== normalizedModelIds.length) throw new UserError(ModelErrEnum.unExist);
    await deleteModelRecords(
      records.map((record) => record._id),
      tx
    );
    if (context.scope === ModelScopeEnum.system) {
      for (const record of records) {
        tx.afterCommit(() => scheduleModelDeprecation({ modelId: record._id, before: record }));
      }
    }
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
  await cleanDeletedModelChannels(names, owner);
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

/** 取得渠道锁后按作用域核对本次绑定的 ID 和名称，跳过已改名、删除或同名重建的模型。 */
export const listCurrentBindingIds = async ({
  models,
  ...owner
}: ModelMutationOwner & { models: readonly { modelId: string; model: string }[] }) => {
  const { filter } = getMutationScope(owner);
  const live = await injectRepo(AIModelRepoToken).listSummariesByModelNamesInScope({
    scope: filter,
    models: models.map(({ model }) => model)
  });
  const idsByName = new Map(live.map(({ model, _id }) => [model, normalizeEntityId(_id)]));
  return new Set(
    models
      .filter(({ model, modelId }) => idsByName.get(model) === normalizeEntityId(modelId))
      .map(({ modelId }) => modelId)
  );
};

/** Mongo 已提交。只尝试本次选择的渠道，失败不回滚模型，也不登记重试。 */
const bindCreatedModels = async ({
  models,
  existing,
  channelIds,
  owner,
  audit
}: {
  models: { _id: string; model: string }[];
  existing?: ReadonlyMap<string, AIModelSummaryDTO>;
  channelIds?: number[];
  owner: ModelMutationOwner;
  audit?: ModelAuditActor;
}): Promise<number> => {
  if (!channelIds?.length) return 0;
  const scope = getChannelScope(owner);
  const uniqueModels = Array.from(new Map(models.map((item) => [item.model, item])).values());
  if (uniqueModels.length === 0) return 0;

  const modelEntryByName = new Map(uniqueModels.map((item) => [item.model, item]));
  const batchResult = await appendModelsToChannels({
    ...scope,
    models: uniqueModels.map((item) => item.model),
    channelIds,
    selectBindableModels: async (candidateNames) => {
      const candidates = candidateNames
        .map((name) => modelEntryByName.get(name))
        .filter((item): item is { _id: string; model: string } => Boolean(item))
        .map(({ _id, model }) => ({ modelId: _id, model }));
      if (candidates.length === 0) return new Set<string>();
      const validIds = await listCurrentBindingIds({ ...owner, models: candidates });
      return new Set(
        candidates.filter(({ modelId }) => validIds.has(modelId)).map(({ model }) => model)
      );
    }
  }).catch((error) => {
    logger.error('Failed to bind models to channels after creation', {
      ...scope,
      models: uniqueModels.map((item) => item.model),
      channelIds,
      error
    });
    return { addedModelsByChannel: [], failures: [] };
  });

  for (const failure of batchResult.failures) {
    logger.error('Failed to bind models to channel after creation', {
      ...scope,
      channelId: failure.channelId,
      models: uniqueModels.map((item) => item.model),
      error: failure.error
    });
  }

  const boundChannelIds = new Set<number>();
  const addedChannelNamesByModel = new Map<string, string[]>();

  for (const item of batchResult.addedModelsByChannel) {
    for (const modelName of item.addedModels) {
      if (existing?.has(modelName)) {
        const list = addedChannelNamesByModel.get(modelName) ?? [];
        list.push(item.channelName);
        addedChannelNamesByModel.set(modelName, list);
      } else {
        boundChannelIds.add(item.channelId);
      }
    }
  }

  if (audit && existing) {
    for (const [modelName, installed] of existing.entries()) {
      const addedChannels = addedChannelNamesByModel.get(modelName);
      if (!addedChannels?.length) continue;
      await writeScopedModelAudit({
        action: 'updateModel',
        channelType: owner.channelType ?? 'system',
        audit,
        model: {
          modelId: installed._id,
          name: installed.name,
          model: modelName,
          provider: installed.provider
        },
        params: { addedChannels }
      });
    }
  }
  return boundChannelIds.size;
};

/** 普通编辑和 JSON 导入共用一次性改名同步，任何渠道错误都不改变已提交的名称。 */
const syncCommittedRename = async (
  change: { modelId: string; oldModel: string; newModel: string },
  owner: ModelMutationOwner
) => {
  const { filter } = getMutationScope(owner);
  const { oldModel, newModel, modelId } = change;
  await syncModelNameInChannels({
    ...getChannelScope(owner),
    oldModel,
    newModel,
    // 等待渠道锁期间可能再次改名或旧名已被复用。只迁移仍属于这次改名的引用。
    canWrite: async () => {
      const live = await injectRepo(AIModelRepoToken).listSummariesByModelNamesInScope({
        scope: filter,
        models: [oldModel, newModel]
      });
      return live.length === 1 && live[0]._id === modelId && live[0].model === newModel;
    }
  }).catch((error) => {
    logger.error('Failed to rename model in channels', { ...change, error });
  });
};

/** 清理已删模型的引用。渠道写锁内排除已被同一作用域其他模型复用的名称。 */
const cleanDeletedModelChannels = async (models: string[], owner: ModelMutationOwner) => {
  if (!models.length) return;
  const { filter } = getMutationScope(owner);
  const scope = getChannelScope(owner);
  await removeModelsFromChannels({
    ...scope,
    models,
    selectUnclaimed: async (names) => {
      const live = await injectRepo(AIModelRepoToken).listSummariesByModelNamesInScope({
        scope: filter,
        models: names
      });
      const remaining = new Set(names);
      for (const item of live) remaining.delete(item.model);
      return remaining;
    }
  }).catch((error) => {
    logger.error('Failed to remove deleted models from channels', { ...scope, models, error });
  });
};

/** JSON 替换只同步本次提交的改名和删除，单个模型失败不阻断后续操作。 */
export const importSystemModels = async ({
  audit,
  ...props
}: Parameters<typeof importSystemModelRecords>[0] & { audit?: ModelAuditActor }) => {
  const changes = await importSystemModelRecords(props);
  const owner = { channelType: 'system' } as const;
  for (const change of changes.renamedModels) {
    await syncCommittedRename(change, owner);
  }
  await cleanDeletedModelChannels(changes.removedModels, owner);
  if (audit) {
    await writeSystemModelAudit({
      audit,
      event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
      params: {
        totalCount: changes.totalCount,
        createdCount: changes.createdCount,
        updatedCount: changes.updatedCount,
        removedCount: changes.removedModels.length,
        ...(changes.renamedModels.length > 0 ? { renamedCount: changes.renamedModels.length } : {})
      }
    });
  }
};
