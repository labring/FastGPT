import { z } from 'zod';
import {
  fallbackEnum,
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum,
  UNKNOWN_ENUM_VALUE
} from '../../../common/zod/enum';
import { ModelTypeEnum } from '../constants';

/** 历史索引模型失效后保留的占位 ID，等待用户选择目标模型重建索引。 */
export const deletedEmbeddingModelId = '0000000000000000000000e1';

const modelAvailabilityIssueStatuses = ['disabled', 'upcoming_deprecation'] as const;
export const modelIssueStatuses = ['invalid', ...modelAvailabilityIssueStatuses] as const;
export const teamModelImpactStatuses = [...modelAvailabilityIssueStatuses, 'active'] as const;
export type ModelIssueStatus = (typeof modelIssueStatuses)[number];
export const ModelIssueStatusReadSchema = requiredFallbackEnum(modelIssueStatuses);
export const ModelIssueStatusWriteSchema = strictEnum(modelIssueStatuses, {
  reason: '模型问题状态用于查询筛选和持久化，必须拒绝未知值'
});

export const datasetModelSlotValues = ['agent', 'vlm', 'audio', 'video', 'embedding'] as const;
export type DatasetModelSlot = (typeof datasetModelSlotValues)[number];
const DatasetModelSlotSchema = fallbackEnum(datasetModelSlotValues);
export const DatasetModelSlotWriteSchema = strictEnum(datasetModelSlotValues, {
  reason: '模型槽位决定替换和持久化的位置，必须拒绝未知值'
});

export const appReplaceableModelTypes = [
  ModelTypeEnum.llm,
  ModelTypeEnum.tts,
  ModelTypeEnum.rerank
] as const;
export const replaceableModelTypes = [
  ...appReplaceableModelTypes,
  ModelTypeEnum.embedding
] as const;
export const ReplaceableModelTypeSchema = optionalFallbackEnum(replaceableModelTypes);
export const AppReplaceableModelTypeSchema = optionalFallbackEnum(appReplaceableModelTypes);

export const AppModelIssueSchema = z
  .object({
    modelId: z.string(),
    status: ModelIssueStatusReadSchema,
    modelType: AppReplaceableModelTypeSchema
  })
  .refine(
    ({ status, modelType }) =>
      status === 'invalid' || status === UNKNOWN_ENUM_VALUE || modelType === undefined,
    { path: ['modelType'], message: 'Only invalid model issues store the model type' }
  );
export type AppModelIssue = Omit<z.infer<typeof AppModelIssueSchema>, 'status'> & {
  status: ModelIssueStatus;
};

export const DatasetModelIssueSchema = z.object({
  modelId: z.string(),
  status: ModelIssueStatusReadSchema,
  slot: DatasetModelSlotSchema
});
export type DatasetModelIssue = Omit<z.infer<typeof DatasetModelIssueSchema>, 'status' | 'slot'> & {
  status: ModelIssueStatus;
  slot: DatasetModelSlot;
};
