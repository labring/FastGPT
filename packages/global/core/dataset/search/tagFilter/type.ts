import { z } from 'zod';
import { strictEnum } from '../../../../common/zod/enum';
import { JsonValueOpenApiMeta } from '../../../../common/zod/openapi';
import {
  DatasetCollectionTagTypeEnum,
  DatasetTagFilterFieldEnum,
  DatasetTagFilterLogicEnum,
  DatasetTagFilterValueModeEnum,
  DatasetTagFilterVersionEnum,
  UI_SUPPORTED_TAG_TYPES
} from '../../constants';
import type { DatasetCollectionTagType } from '../../type';

export type DatasetTagFilterValueMode =
  (typeof DatasetTagFilterValueModeEnum)[keyof typeof DatasetTagFilterValueModeEnum];

export type DatasetTagFilterField =
  (typeof DatasetTagFilterFieldEnum)[keyof typeof DatasetTagFilterFieldEnum];

export const DatasetTagFilterVersionSchema = strictEnum(DatasetTagFilterVersionEnum, {
  reason: '标签过滤 DSL 版本协议强校验'
});
export type DatasetTagFilterVersion = z.infer<typeof DatasetTagFilterVersionSchema>;

/** 标签过滤支持的标签类型。string 只接受接口下发。 */
export const WorkflowTagFilterTagTypeSchema = strictEnum(
  [DatasetCollectionTagTypeEnum.string, ...UI_SUPPORTED_TAG_TYPES] as const,
  { reason: '标签过滤条件类型与操作符兼容性强绑定，不可静默降级' }
);
export type WorkflowTagFilterTagType = z.infer<typeof WorkflowTagFilterTagTypeSchema>;

export const DatasetTagFilterConditionSchema = z.object({
  field: strictEnum(DatasetTagFilterFieldEnum, {
    reason: '标签过滤字段语义强校验'
  }).optional(),
  tag: z.string().optional(),
  tagType: WorkflowTagFilterTagTypeSchema.optional(),
  op: z.string().optional(),
  valueMode: strictEnum(DatasetTagFilterValueModeEnum, {
    reason: '标签过滤值模式（字面量/变量引用）强校验'
  }).optional(),
  value: z
    .unknown()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '筛选值' })
});
export type DatasetTagFilterCondition = z.infer<typeof DatasetTagFilterConditionSchema>;

export const DatasetTagFilterValueSchema = z.object({
  logic: strictEnum(DatasetTagFilterLogicEnum, {
    reason: '标签过滤逻辑连接符（and/or）强校验，不可静默改变查询语义'
  }),
  conditions: z.array(DatasetTagFilterConditionSchema),
  open: z.boolean().optional()
});
export type DatasetTagFilterValue = z.infer<typeof DatasetTagFilterValueSchema>;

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
  tagType?: DatasetCollectionTagType
): tagType is WorkflowTagFilterTagType => WorkflowTagFilterTagTypeSchema.safeParse(tagType).success;

/** 判断节点/表单 value 是否为新版条件行结构。 */
export const isDatasetTagFilterValue = (value: unknown): value is DatasetTagFilterValue => {
  return DatasetTagFilterValueSchema.safeParse(value).success;
};
