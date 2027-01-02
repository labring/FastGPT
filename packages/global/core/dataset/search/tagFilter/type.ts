import { z } from 'zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../../common/zod/enum';
import { JsonValueOpenApiMeta } from '../../../../common/zod/openapi';
import {
  DatasetCollectionTagTypeEnum,
  DatasetTagFilterFieldEnum,
  DatasetTagFilterLogicEnum,
  DatasetTagFilterValueModeEnum,
  DatasetTagFilterVersionEnum,
  UI_SUPPORTED_TAG_TYPES
} from '../../constants';
import type { DatasetCollectionTagType, DatasetCollectionTagTypeRead } from '../../type';

export type DatasetTagFilterValueMode =
  (typeof DatasetTagFilterValueModeEnum)[keyof typeof DatasetTagFilterValueModeEnum];

export type DatasetTagFilterField =
  (typeof DatasetTagFilterFieldEnum)[keyof typeof DatasetTagFilterFieldEnum];

export const DatasetTagFilterVersionSchema = fallbackEnum(
  DatasetTagFilterVersionEnum,
  DatasetTagFilterVersionEnum.legacy
);
export type DatasetTagFilterVersion = z.infer<typeof DatasetTagFilterVersionSchema>;

const WORKFLOW_TAG_FILTER_TAG_TYPES = [
  DatasetCollectionTagTypeEnum.string,
  ...UI_SUPPORTED_TAG_TYPES
] as const;

/** 标签过滤支持的标签类型。string 只接受接口下发。 */
export const WorkflowTagFilterTagTypeSchema = strictEnum(WORKFLOW_TAG_FILTER_TAG_TYPES, {
  reason: '工作流标签筛选类型守卫与选项交集计算仅接受受支持的标签类型，不可静默降级'
});
export type WorkflowTagFilterTagType = z.infer<typeof WorkflowTagFilterTagTypeSchema>;

export const DatasetTagFilterConditionSchema = z.object({
  field: optionalFallbackEnum(DatasetTagFilterFieldEnum),
  tag: z.string().optional(),
  tagType: optionalFallbackEnum(WORKFLOW_TAG_FILTER_TAG_TYPES),
  op: z.string().optional(),
  valueMode: optionalFallbackEnum(DatasetTagFilterValueModeEnum),
  value: z
    .unknown()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '筛选值' })
});
export type DatasetTagFilterCondition = z.infer<typeof DatasetTagFilterConditionSchema>;

export const DatasetTagFilterValueSchema = z.object({
  logic: strictEnum(DatasetTagFilterLogicEnum, {
    reason: '标签条件逻辑组合运算符决定与/或语义且用于工作流 IO 联合判别，不可静默降级'
  }),
  /** 自动模式标记，条件在检索时按用户问题生成。 */
  mode: z.literal('auto').optional(),
  conditions: z.array(DatasetTagFilterConditionSchema),
  open: z.boolean().optional()
});
export type DatasetTagFilterValue = z.infer<typeof DatasetTagFilterValueSchema>;

const DatasetTagFilterRawConditionSchema = DatasetTagFilterConditionSchema.extend({
  field: z
    .unknown()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '筛选字段' }),
  tagType: z
    .unknown()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '标签类型' }),
  valueMode: z
    .unknown()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '取值模式' })
}).loose();

/** 持久化与编辑态回写使用的宽松结构：保留高版本未知枚举与扩展字段，避免加载或局部编辑时丢失配置。 */
export const DatasetTagFilterRawValueSchema = DatasetTagFilterValueSchema.extend({
  conditions: z.array(DatasetTagFilterRawConditionSchema)
}).loose();

export type DatasetTagFilterRawCondition = z.infer<typeof DatasetTagFilterRawConditionSchema>;
export type DatasetTagFilterRawValue = z.infer<typeof DatasetTagFilterRawValueSchema>;

export type WorkflowTagFilterOption = {
  tag: string;
  tagType: WorkflowTagFilterTagType;
  options: string[];
};

/** 原始检索载荷结构：顶层包含 tags、createTime、collectionIds 等过滤条件。 */
export type DatasetSearchValue = {
  tags?: { $and?: unknown[]; $or?: unknown[] };
  createTime?: { $gte?: string; $lte?: string };
  collectionIds?: string[];
  [key: string]: unknown;
};

export type TagConditionObject = Record<string, Record<string, unknown>>;

export const createEmptyTagFilterCondition = (): DatasetTagFilterCondition => ({
  tag: '',
  op: '',
  valueMode: DatasetTagFilterValueModeEnum.input,
  value: undefined
});

export const createEmptyTagFilterValue = (): DatasetTagFilterValue => ({
  logic: DatasetTagFilterLogicEnum.AND,
  conditions: [createEmptyTagFilterCondition()]
});

export const isWorkflowTagFilterTagType = (
  tagType?: DatasetCollectionTagType | DatasetCollectionTagTypeRead
): tagType is WorkflowTagFilterTagType => WorkflowTagFilterTagTypeSchema.safeParse(tagType).success;

/**
 * 同时返回归一化视图（供展示与执行消费）和通过结构校验的原始持久化对象（供裁剪与局部回写保留未知字段/枚举）。
 * 非新版条件行结构返回 undefined。
 */
export const parseDatasetTagFilterState = (
  value: unknown
): { parsed: DatasetTagFilterValue; raw: DatasetTagFilterRawValue } | undefined => {
  const parsedResult = DatasetTagFilterValueSchema.safeParse(value);
  if (!parsedResult.success) return undefined;
  const rawResult = DatasetTagFilterRawValueSchema.safeParse(value);
  if (!rawResult.success) return undefined;
  return {
    parsed: parsedResult.data,
    raw: rawResult.data
  };
};

/** 解析并归一化新版条件行结构；非条件行结构返回 undefined。 */
export const parseDatasetTagFilterValue = (value: unknown): DatasetTagFilterValue | undefined =>
  parseDatasetTagFilterState(value)?.parsed;
