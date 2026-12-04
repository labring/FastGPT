import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isWorkflowModelExpression } from '@fastgpt/global/common/workflow/model';
import { ModelScopeEnum, type ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import { Types } from '@fastgpt/service/common/mongo';

const readPrimitiveModelId = (value: unknown): string | undefined => {
  if (value instanceof Types.ObjectId) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

/** 复用发布资源快照的取值规则，支持字符串、数字、ObjectId 及 `{ modelId }` / `{ id }` 历史对象。 */
export const extractStaticModelId = (value: unknown): string | undefined => {
  const direct = readPrimitiveModelId(value);
  const raw =
    direct ??
    (value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (readPrimitiveModelId('modelId' in value ? value.modelId : undefined) ??
        readPrimitiveModelId('id' in value ? value.id : undefined))
      : undefined);
  if (!raw || isWorkflowModelExpression(raw)) return undefined;
  return raw;
};

/** 将稳定 ID 或旧名称归一为静态引用，保留空值与动态表达式的运行时语义。 */
export const getStaticModelReference = (reference: { modelId?: unknown; model?: unknown }) => {
  const value = getModelReferenceValue(reference);
  const raw = extractStaticModelId(value);
  if (!raw) return;
  return isEmptyModelValue(reference.modelId)
    ? { model: raw }
    : { modelId: normalizeEntityId(raw) };
};

/** 使用该次团队目录快照查找模型。与运行时一致，只有系统模型支持按旧名称解析，按类型精确匹配。 */
export const createReferenceModelLookup = (models: readonly AIModelDataType[]) => {
  const byId = new Map(models.map((model) => [model.modelId, model]));
  const systemModels = models.filter(({ scope }) => scope === ModelScopeEnum.system);
  const byName = new Map(systemModels.map((model) => [model.model, model]));
  const byTypeAndName = new Map(
    systemModels.map((model) => [`${model.type}:${model.model}`, model])
  );
  const find = ({ modelId, model }: ModelReferenceType, type?: ModelTypeEnum) => {
    if (typeof modelId === 'string' && !isEmptyModelValue(modelId)) {
      return byId.get(normalizeEntityId(modelId));
    }
    if (typeof model !== 'string') return undefined;
    return type ? byTypeAndName.get(`${type}:${model}`) : byName.get(model);
  };
  return { byId, find, isMissingModelId: (id: string) => !byId.has(id) };
};
