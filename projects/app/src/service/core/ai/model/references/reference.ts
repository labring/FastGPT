import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  extractStaticModelId,
  readBsonObjectId
} from '@fastgpt/global/common/workflow/model/parse';
import { ModelScopeEnum, type ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';

/** 将稳定 ID 或旧名称归一为静态引用，保留 BSON ObjectId 稳定 ID 语义及空值/动态表达式的运行时语义。 */
export const getStaticModelReference = (reference: { modelId?: unknown; model?: unknown }) => {
  const value = getModelReferenceValue(reference);
  const objectId = readBsonObjectId(value);
  if (objectId) return { modelId: objectId };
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
