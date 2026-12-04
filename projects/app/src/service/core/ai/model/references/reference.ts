import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { extractStaticModelId } from '@fastgpt/global/common/workflow/model/parse';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';

/** 将静态模型 ID 归一为规范引用，保留空值与动态表达式的运行时语义。 */
export const getStaticModelReference = (reference: { modelId?: unknown }) => {
  const raw = extractStaticModelId(reference.modelId);
  if (!raw) return;
  return { modelId: normalizeEntityId(raw) };
};

/** 使用该次团队目录快照按稳定 modelId 查找模型。 */
export const createReferenceModelLookup = (models: readonly AIModelDataType[]) => {
  const byId = new Map(models.map((model) => [model.modelId, model]));
  const find = ({ modelId }: ModelReferenceType) => {
    if (typeof modelId !== 'string' || isEmptyModelValue(modelId)) return undefined;
    return byId.get(normalizeEntityId(modelId));
  };
  return { byId, find, isMissingModelId: (id: string) => !byId.has(id) };
};
