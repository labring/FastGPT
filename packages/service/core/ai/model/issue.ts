import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { extractStaticModelId } from '@fastgpt/global/common/workflow/model/parse';
import type { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  AppReplaceableModelTypeSchema,
  datasetModelSlotValues,
  type AppModelIssue,
  type DatasetModelIssue,
  type ModelIssueStatus
} from '@fastgpt/global/core/ai/model/issue';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import type { ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import { datasetModelSlots } from '@fastgpt/global/core/dataset/constants';

type ModelStatusFields = {
  isActive?: boolean | null;
  isUpcomingDeprecation?: boolean | null;
  deleteTime?: Date | null;
};
type IssueModel = ModelStatusFields & { type: ModelTypeEnum };
type IssueModelLookup = { byId: ReadonlyMap<string, IssueModel> };
type DatasetModelFields = Partial<
  Record<(typeof datasetModelSlots)[keyof typeof datasetModelSlots], unknown>
>;

/** 只在当前目录没有模型、模型停用或已经标记下架时返回问题状态。 */
export const resolveEffectiveModelStatus = (
  model?: ModelStatusFields | null,
  teamDisabled = false
): ModelIssueStatus | 'active' => {
  if (!model || (model.deleteTime !== null && model.deleteTime !== undefined)) return 'invalid';
  if (!model.isActive || teamDisabled) return 'disabled';
  return model.isUpcomingDeprecation ? 'upcoming_deprecation' : 'active';
};

/** 团队停用系统模型的覆写入口，目前没有覆写数据，且不访问数据库。 */
export const findTeamDisabledSystemModels = async (_scope: {
  teamIds: readonly string[];
  modelIds: readonly string[];
}): Promise<Map<string, Set<string>>> => new Map();

/** 将静态模型 ID 归一为规范引用，保留空值与动态表达式的运行时语义。 */
export const getStaticModelReference = (reference: { modelId?: unknown }) => {
  const raw = extractStaticModelId(reference.modelId);
  if (!raw) return;
  return { modelId: normalizeEntityId(raw) };
};

/** 使用该次团队目录快照按稳定 modelId 查找模型。 */
export const createReferenceModelLookup = <Model extends { modelId: string }>(
  models: readonly Model[]
) => {
  const byId = new Map(models.map((model) => [normalizeEntityId(model.modelId), model]));
  const find = ({ modelId }: ModelReferenceType) => {
    if (typeof modelId !== 'string' || isEmptyModelValue(modelId)) return undefined;
    return byId.get(normalizeEntityId(modelId));
  };
  return { byId, find };
};

/** 重算发布态 App 的问题，已删除模型可从按需读取的元数据恢复类型。 */
export const computeAppModelIssues = ({
  modelIds,
  lookup,
  deletedModelTypeById
}: {
  modelIds: readonly string[];
  lookup: IssueModelLookup;
  deletedModelTypeById?: ReadonlyMap<string, string>;
}): AppModelIssue[] =>
  Array.from(new Set(modelIds.map(normalizeEntityId)))
    .sort()
    .flatMap((modelId) => {
      const model = lookup.byId.get(modelId);
      const type = model?.type ?? deletedModelTypeById?.get(modelId);
      const modelType = AppReplaceableModelTypeSchema.parse(type);
      if (type !== undefined && modelType === undefined) return [];
      const status = resolveEffectiveModelStatus(model);
      if (status === 'active') return [];
      return [{ modelId, status, ...(status === 'invalid' && modelType && { modelType }) }];
    });

/** 按固定槽位顺序重算知识库问题，忽略未配置的槽位。 */
export const computeDatasetModelIssues = (
  dataset: DatasetModelFields,
  lookup: IssueModelLookup
): DatasetModelIssue[] =>
  datasetModelSlotValues.flatMap((slot) => {
    const ref = getStaticModelReference({ modelId: dataset[datasetModelSlots[slot]] });
    if (!ref) return [];
    const status = resolveEffectiveModelStatus(lookup.byId.get(ref.modelId));
    return status === 'active' ? [] : [{ modelId: ref.modelId, slot, status }];
  });
