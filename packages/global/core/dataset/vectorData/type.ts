import z from 'zod';
import { IntSchema } from '../../../common/zod';
import { optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';

/** 行数仅缓存在 Redis；Mongo 内部元数据按提供商记录局部索引生命周期。 */
export const DatasetVectorIndexStateSchema = strictEnum(
  ['none', 'pending', 'building', 'ready', 'removing', 'failed'] as const,
  {
    reason: '向量局部索引状态机流转决定建图并发门禁与写回约束，不可静默降级'
  }
);
export const DatasetVectorIndexStateOptionalReadSchema = optionalFallbackEnum(
  DatasetVectorIndexStateSchema.enum
);
export const DatasetVectorDataSchema = z.object({
  pgIndex: DatasetVectorIndexStateOptionalReadSchema,
  pgIndexCheckedAt: z.date().optional(),
  openGaussIndex: DatasetVectorIndexStateOptionalReadSchema,
  openGaussIndexCheckedAt: z.date().optional()
});
export type DatasetVectorData = z.infer<typeof DatasetVectorDataSchema>;

/** 一次召回共享同一份路由快照，避免多个 query 重复统计知识库。 */
export const DatasetVectorSearchDataSchema = z.object({
  datasetId: z.string(),
  rows: IntSchema,
  pgIndex: DatasetVectorIndexStateOptionalReadSchema,
  openGaussIndex: DatasetVectorIndexStateOptionalReadSchema
});
export type DatasetVectorSearchData = z.infer<typeof DatasetVectorSearchDataSchema>;
