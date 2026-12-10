import z from 'zod';
import { IntSchema } from '../../../common/zod';
import { strictEnum } from '../../../common/zod/enum';

/** 行数仅缓存在 Redis；Mongo 内部元数据按提供商记录局部索引生命周期。 */
export const DatasetVectorIndexStateSchema = strictEnum(
  ['none', 'pending', 'building', 'ready', 'removing', 'failed'],
  { reason: '向量索引生命周期状态机强校验，避免异常状态误触发重建或查询路由' }
);
export const DatasetVectorDataSchema = z.object({
  pgIndex: DatasetVectorIndexStateSchema.optional(),
  pgIndexCheckedAt: z.date().optional(),
  openGaussIndex: DatasetVectorIndexStateSchema.optional(),
  openGaussIndexCheckedAt: z.date().optional()
});
export type DatasetVectorData = z.infer<typeof DatasetVectorDataSchema>;

/** 一次召回共享同一份路由快照，避免多个 query 重复统计知识库。 */
export const DatasetVectorSearchDataSchema = z.object({
  datasetId: z.string(),
  rows: IntSchema,
  pgIndex: DatasetVectorIndexStateSchema.optional(),
  openGaussIndex: DatasetVectorIndexStateSchema.optional()
});
export type DatasetVectorSearchData = z.infer<typeof DatasetVectorSearchDataSchema>;
