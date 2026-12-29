import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { UserError } from '@fastgpt/global/common/error/utils';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { NEW_MODEL_SORT_ORDER } from '@fastgpt/global/core/ai/model/order';
import { normalizeModelPricingForSave } from '@fastgpt/global/core/ai/model/pricing';
import { normalizeModelReasoningEffortForSave } from '@fastgpt/global/core/ai/model/utils';
import { type ParsedSystemModelsWithJsonBody } from '@fastgpt/global/openapi/core/ai/model/api';
import { deleteModelRecords } from './cleanup';
import { getSystemModelDeprecationUpdate, scheduleModelDeprecation } from './deprecation';
import { collectModelStatusChange, runModelTransactionWithIssueScan } from './issueScan';
import { updatedReloadSystemModel } from './catalog/service';
import { getModelConfigUpdate } from './utils';

/**
 * 用导入配置替换系统模型集合，保留可匹配实例的稳定 ID 与原有展示顺序，并在同一事务内清理派生权限与探测记录。
 * 输入中的 sortOrder 始终忽略；新建模型写入置顶位 `0`，无需修改存量模型的 sortOrder。
 */
export const importSystemModels = async ({ config }: ParsedSystemModelsWithJsonBody) => {
  const latestRecords = config.map((record) => ({
    record,
    modelId: normalizeEntityId(record.modelId)
  }));

  const assertNoDuplicateIds = (models: Array<{ modelId: string }>) => {
    const modelIds = new Set<string>();
    for (const model of models) {
      if (modelIds.has(model.modelId)) throw new UserError(`Duplicate modelId: ${model.modelId}`);
      modelIds.add(model.modelId);
    }
  };
  assertNoDuplicateIds(latestRecords);

  const context = { scope: ModelScopeEnum.system } as const;
  const changes = await runModelTransactionWithIssueScan(context, async (tx, revision) => {
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const existingModels = await aiModelRepo.listSystemModelIdentities({ tx });
    const existing = existingModels.map((model) => ({
      ...model,
      modelId: normalizeEntityId(model._id)
    }));
    const existingModelMap = new Map(existing.map((model) => [model.modelId, model]));
    const existingModelNameMap = new Map(existing.map((model) => [model.model, model]));
    const resolvedLocalModelIds = new Set<string>();

    const importedModels = latestRecords.map(({ record, modelId }) => {
      const existingByModelId = existingModelMap.get(modelId);
      const existingByModelName =
        typeof record.model === 'string' ? existingModelNameMap.get(record.model) : undefined;
      const existingModel = existingByModelId ?? existingByModelName;

      if (existingModel) {
        if (resolvedLocalModelIds.has(existingModel.modelId)) {
          throw new UserError(
            `Conflicting import: multiple records map to local model ${existingModel.modelId}`
          );
        }
        resolvedLocalModelIds.add(existingModel.modelId);
      }

      if (existingModel && existingModel.type !== record.type) {
        throw new UserError(`Model type cannot be changed: ${modelId}`);
      }
      return { data: record, existingModel };
    });

    const resolvedModels = importedModels.map(
      ({ data: { modelId: _ignoredModelId, ...importedData }, existingModel }) => {
        const { sortOrder: _sortOrder, ...normalized } = normalizeModelReasoningEffortForSave(
          normalizeModelPricingForSave(importedData)
        );
        // JSON 是全量替换。缺省日期清空原计划，旧文件的预警布尔值不参与计算。
        const modelData = {
          ...normalized,
          ...getSystemModelDeprecationUpdate({
            existing: existingModel,
            plannedDeprecationAt: normalized.plannedDeprecationAt ?? null,
            isActive: normalized.isActive,
            restoreDisabledHistory: true
          })
        };
        return {
          // 新建项预分配本地 ID，让提交后的任务使用实际写入的 ID，而非外部源实例的 ID。
          modelId: existingModel?.modelId ?? createEntityId(),
          model: modelData.model,
          modelData,
          isExistingModel: existingModel !== undefined
        };
      }
    );

    const modelNames = new Set<string>();
    for (const model of resolvedModels) {
      if (modelNames.has(model.model)) throw new UserError(`Duplicate model: ${model.model}`);
      modelNames.add(model.model);

      const conflictingModel = existingModelNameMap.get(model.model);
      if (conflictingModel && conflictingModel.modelId !== model.modelId) {
        throw new UserError(`Model identifier already in use: ${model.model}`);
      }
    }

    const retainedModelIds = new Set(
      resolvedModels.filter((model) => model.isExistingModel).map((model) => model.modelId)
    );
    const removedModels = existingModels.filter(
      ({ _id }) => !retainedModelIds.has(normalizeEntityId(_id))
    );
    await deleteModelRecords(
      removedModels.map(({ _id }) => _id),
      tx
    );
    for (const record of removedModels) {
      tx.afterCommit(() => scheduleModelDeprecation({ modelId: record._id, before: record }));
    }

    if (resolvedModels.length > 0) {
      await aiModelRepo.bulkSyncSystemModels({
        operations: resolvedModels.map(({ modelId, modelData, isExistingModel }) =>
          isExistingModel
            ? {
                kind: 'updateExisting' as const,
                modelId,
                patch: getModelConfigUpdate(modelData)
              }
            : {
                kind: 'upsertNew' as const,
                data: {
                  ...modelData,
                  _id: modelId,
                  scope: ModelScopeEnum.system,
                  sortOrder: NEW_MODEL_SORT_ORDER
                }
              }
        ),
        tx
      });
      for (const { modelId, modelData } of resolvedModels) {
        const before = existingModelMap.get(modelId);
        tx.afterCommit(() =>
          scheduleModelDeprecation({
            modelId,
            before,
            after: { ...modelData, isActive: modelData.isActive ?? before?.isActive }
          })
        );
      }
    }
    const updatedCount = resolvedModels.filter((model) => model.isExistingModel).length;
    return {
      totalCount: resolvedModels.length,
      createdCount: resolvedModels.length - updatedCount,
      updatedCount,
      renamedModels: resolvedModels.flatMap((model) => {
        const oldModel = existingModelMap.get(model.modelId)?.model;
        return oldModel && oldModel !== model.model
          ? [{ modelId: model.modelId, oldModel, newModel: model.model }]
          : [];
      }),
      removedModels: removedModels.map(({ model }) => model),
      issueChanges: [
        ...removedModels.flatMap((model) =>
          collectModelStatusChange({
            modelId: model._id,
            modelScope: context.scope,
            revision,
            before: model,
            after: null
          })
        ),
        ...resolvedModels.flatMap(({ modelId, modelData, isExistingModel }) => {
          const previous = isExistingModel ? existingModelMap.get(modelId) : undefined;
          if (!previous) return [];
          return collectModelStatusChange({
            modelId,
            modelScope: context.scope,
            revision,
            before: previous,
            // 导入未提供的状态字段保留原值，与配置写入保持一致。
            after: {
              isActive: modelData.isActive ?? previous.isActive,
              isUpcomingDeprecation:
                modelData.isUpcomingDeprecation ?? previous.isUpcomingDeprecation
            }
          });
        })
      ]
    };
  });

  await updatedReloadSystemModel();
  return changes;
};
