import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isWorkflowModelExpression } from '@fastgpt/global/common/workflow/model';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { getModelReferenceValue, isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import { Types } from '@fastgpt/service/common/mongo';

/** 将稳定 ID 或旧名称归一为静态引用，保留空值与动态表达式的运行时语义。 */
export const getStaticModelReference = (reference: { modelId?: unknown; model?: unknown }) => {
  const value = getModelReferenceValue(reference);
  if (value instanceof Types.ObjectId) return { modelId: String(value) };
  if (typeof value !== 'string' || isEmptyModelValue(value) || isWorkflowModelExpression(value)) {
    return;
  }
  return isEmptyModelValue(reference.modelId)
    ? { model: value }
    : { modelId: normalizeEntityId(value) };
};

/** 使用该次团队目录快照查找模型。与运行时一致，只有系统模型支持按旧名称解析。 */
export const createReferenceModelLookup = (models: readonly AIModelDataType[]) => {
  const byId = new Map(models.map((model) => [model.modelId, model]));
  const byName = new Map(
    models
      .filter(({ scope }) => scope === ModelScopeEnum.system)
      .map((model) => [model.model, model])
  );
  const find = ({ modelId, model }: ModelReferenceType) => {
    if (typeof modelId === 'string' && !isEmptyModelValue(modelId)) return byId.get(modelId);
    return typeof model === 'string' ? byName.get(model) : undefined;
  };
  return { byId, find, isMissingModelId: (id: string) => !byId.has(id) };
};
