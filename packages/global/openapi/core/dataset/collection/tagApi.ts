import z from 'zod';
import { strictEnum } from '../../../../common/zod/enum';
import { EntityIdStringSchema } from '../../../../common/string/entityId';
import {
  DatasetCollectionTagTypeEnum,
  CollectionTagValueSchema,
  CollectionTagValueFieldSchema,
  DatasetCollectionTagOptionsSchema
} from '../../../../core/dataset/type';

export const BatchCollectionTagModeEnum = {
  add: 'add',
  remove: 'remove'
} as const;
const BatchCollectionTagModeSchema = strictEnum(
  [BatchCollectionTagModeEnum.add, BatchCollectionTagModeEnum.remove],
  { reason: '批量集合标签操作模式写接口强校验' }
);

/* ============================================================================
 * API: 创建集合标签
 * Route: POST /proApi/core/dataset/tag/create
 * ============================================================================ */
export const CreateDatasetCollectionTagBodySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  tag: z.string().trim().min(1).meta({ description: '标签名称' }),
  tagType: strictEnum(DatasetCollectionTagTypeEnum, {
    reason: '创建集合标签类型写接口强校验'
  })
    .optional()
    .meta({
      description: '标签类型：string(默认)/number/datetime/array'
    })
});
export type CreateDatasetCollectionTagParams = z.infer<typeof CreateDatasetCollectionTagBodySchema>;

/* ============================================================================
 * API: 批量为集合添加标签
 * Route: POST /proApi/core/dataset/tag/addToCollections
 * ============================================================================ */
export const AddTagsToCollectionsBodySchema = z.object({
  originCollectionIds: z
    .array(EntityIdStringSchema)
    .meta({ description: '来源集合 ID 列表（用于复制标签）' }),
  collectionIds: z.array(EntityIdStringSchema).meta({ description: '目标集合 ID 列表' }),
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  tag: z
    .string()
    .trim()
    .min(1)
    .meta({ description: '标签 ID（无集合变更的空操作请求仅校验非空）' }),
  value: z.string().optional().meta({ description: '标签值（仅 string 类型标签支持）' })
});

/* ============================================================================
 * API: 更新集合标签
 * Route: POST /proApi/core/dataset/tag/update
 * ============================================================================ */
export const UpdateDatasetCollectionTagBodySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  tagId: EntityIdStringSchema.meta({ description: '标签 ID' }),
  tag: z.string().trim().min(1).meta({ description: '新标签名称' }),
  options: DatasetCollectionTagOptionsSchema.optional().meta({
    description: '选项类标签的预设选项，传入时覆盖原有选项'
  }),
  renames: z
    .array(
      z.object({
        from: z.string().trim().min(1).meta({ description: '旧选项值' }),
        to: z.string().trim().min(1).meta({ description: '新选项值' })
      })
    )
    .optional()
    .meta({
      description: '重命名的预设选项映射列表，用于同步更新知识库中集合的相应打标值'
    })
});
export type UpdateDatasetCollectionTagParams = z.infer<typeof UpdateDatasetCollectionTagBodySchema>;

/* ============================================================================
 * API: 删除集合标签
 * Route: DELETE /proApi/core/dataset/tag/delete
 * ============================================================================ */
export const DeleteDatasetCollectionTagQuerySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  id: EntityIdStringSchema.meta({ description: '标签 ID' })
});

/* ============================================================================
 * API: 获取知识库全部标签
 * Route: GET /proApi/core/dataset/tag/getAllTags
 * ============================================================================ */
export const GetAllDatasetTagsQuerySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' })
});

/* ============================================================================
 * API: 批量 Upsert 标签
 * Route: POST /proApi/core/dataset/tag/batchUpsert
 * ============================================================================ */
const BatchUpsertTagItemSchema = z.object({
  tag: z.string().trim().min(1).meta({ description: '标签名称' }),
  tagType: strictEnum(DatasetCollectionTagTypeEnum, {
    reason: '批量创建集合标签类型写接口强校验'
  })
    .optional()
    .meta({ description: '标签类型' })
});
export const BatchUpsertTagsBodySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  tags: z.array(BatchUpsertTagItemSchema).min(1).meta({ description: '标签列表' })
});

/* ============================================================================
 * API: 设置单个 Collection 标签值
 * Route: POST /proApi/core/dataset/tag/setCollectionTags
 * ============================================================================ */
export const SetCollectionTagsBodySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  collectionId: EntityIdStringSchema.meta({ description: '集合 ID' }),
  tags: z
    .array(
      CollectionTagValueSchema.extend({
        tagId: EntityIdStringSchema.meta({ description: '引用 dataset_collection_tags_v2._id' })
      })
    )
    .meta({ description: '标签值列表' })
});
export type SetCollectionTagsParams = z.infer<typeof SetCollectionTagsBodySchema>;

/* ============================================================================
 * API: 批量设置 Collection 标签值
 * Route: POST /proApi/core/dataset/tag/batchSetCollectionTags
 * ============================================================================ */
const BatchSetCollectionTagItemSchema = z.object({
  tagId: EntityIdStringSchema.meta({ description: '引用 dataset_collection_tags_v2._id' }),
  value: CollectionTagValueFieldSchema.optional().meta({
    description: 'add：必填标签值。remove：省略则移除整个标签；array 传入 string[] 时只移除这些选项'
  }),
  append: z.boolean().optional().meta({
    description:
      '仅 array 类型的 add 生效：true 时将选项追加到已有选项列表中（去重），缺省或 false 为覆盖'
  })
});
export type BatchSetCollectionTagItem = z.infer<typeof BatchSetCollectionTagItemSchema>;

export const BatchSetCollectionTagsBodySchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  collectionIds: z.array(EntityIdStringSchema).min(1).meta({ description: '集合 ID 列表' }),
  mode: BatchCollectionTagModeSchema.default(BatchCollectionTagModeEnum.add).meta({
    description: 'add：批量添加/覆盖标签；remove：批量移除标签或选项值'
  }),
  tags: z.array(BatchSetCollectionTagItemSchema).meta({ description: '标签操作列表' })
});
export type BatchSetCollectionTagsParams = z.infer<typeof BatchSetCollectionTagsBodySchema>;
