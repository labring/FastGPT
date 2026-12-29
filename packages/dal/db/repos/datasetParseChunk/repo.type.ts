import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  DatasetDataSystemPageRangeSchema,
  TolerantSystemPageRangeReadSchema
} from '@fastgpt/global/core/dataset/pageRange';
import { datasetDataDocumentTrainingStatuses } from '@fastgpt/global/core/dataset/data/utils';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbSession, DbWriteOptions } from '../../types';

export const MAX_DATASET_PARSE_CHUNK_PAGE_SIZE = 1000;

/** 暂存解析分块的转正目标表：`data` 写入 `dataset_datas`，`qa` 写入 `dataset_qa_trainings`。 */
export const DatasetParseChunkTargetSchema = strictEnum(['data', 'qa'] as const, {
  reason: '暂存解析分块转正目标表必须明确为 data 或 qa，不可静默降级'
});
export type DatasetParseChunkTarget = z.infer<typeof DatasetParseChunkTargetSchema>;

/** 暂存解析分块允许落库的首次索引/增强工作阶段（仅 target=data 时必填）。 */
export const DatasetParseChunkIndexStatusSchema = strictEnum(datasetDataDocumentTrainingStatuses, {
  reason: '暂存解析分块写入 dataset_datas 时的首次索引或增强阶段不可静默降级'
});

const DatasetParseChunkDraftIndexWriteSchema = z.object({
  type: strictEnum(DatasetDataIndexTypeEnum, {
    reason: '写入暂存草稿索引类型不可静默降级'
  }).optional(),
  text: z.string()
});

const DatasetParseChunkDraftIndexReadSchema = z.object({
  type: strictEnum(DatasetDataIndexTypeEnum, {
    reason: '读取暂存草稿索引类型不可静默降级'
  }).default(DatasetDataIndexTypeEnum.custom),
  text: z.string()
});

/** 写入单条解析暂存分块的严格契约。 */
export const CreateDatasetParseChunkWriteSchema = z
  .object({
    _id: EntityIdStringSchema.optional(),
    teamId: EntityIdStringSchema,
    tmbId: EntityIdStringSchema,
    datasetId: EntityIdStringSchema,
    collectionId: EntityIdStringSchema,
    parseRunId: z.string().min(1),
    trainingRunId: z.string().min(1).optional(),
    target: DatasetParseChunkTargetSchema.optional(),
    seq: z.number().int().nonnegative(),
    q: z.string().optional(),
    a: z.string().optional(),
    imageId: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    systemPageRange: DatasetDataSystemPageRangeSchema.optional(),
    chunkIndex: z.number().int().nonnegative().optional(),
    draftIndexes: z.array(DatasetParseChunkDraftIndexWriteSchema).optional(),
    indexStatus: DatasetParseChunkIndexStatusSchema.optional(),
    synonymVersion: z.number().int().nonnegative().optional(),
    trainingIndexSize: z.number().optional(),
    createdAt: PersistedDateSchema
  })
  .superRefine((val, ctx) => {
    const target = val.target ?? 'data';
    if (target === 'data' && val.indexStatus === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['indexStatus'],
        message: 'indexStatus is required when target is data'
      });
    }
  });
export type CreateDatasetParseChunkWriteInput = z.input<typeof CreateDatasetParseChunkWriteSchema>;

/** 搬运转正时读取暂存分块的领域模型。 */
export const DatasetParseChunkReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: EntityIdSchema,
    datasetId: EntityIdSchema,
    collectionId: EntityIdSchema,
    parseRunId: z.string().min(1),
    trainingRunId: optionalNullToUndefined(z.string().min(1)),
    target: nullishToDefault(DatasetParseChunkTargetSchema, 'data'),
    seq: nullishToDefault(z.number().int().nonnegative(), 0),
    q: nullishToDefault(z.string(), ''),
    a: optionalNullToUndefined(z.string()),
    imageId: optionalNullToUndefined(z.string()),
    metadata: optionalNullToUndefined(z.record(z.string(), z.unknown())),
    systemPageRange: TolerantSystemPageRangeReadSchema,
    chunkIndex: nullishToDefault(z.number().int().nonnegative(), 0),
    draftIndexes: optionalNullToUndefined(z.array(DatasetParseChunkDraftIndexReadSchema)),
    indexStatus: optionalNullToUndefined(DatasetParseChunkIndexStatusSchema),
    synonymVersion: optionalNullToUndefined(z.number().int().nonnegative()),
    trainingIndexSize: optionalNullToUndefined(z.number()),
    createdAt: PersistedDateSchema
  })
  .superRefine((val, ctx) => {
    if (val.target === 'data' && val.indexStatus === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['indexStatus'],
        message: 'indexStatus is required when target is data'
      });
    }
  });
export type DatasetParseChunkDTO = z.infer<typeof DatasetParseChunkReadSchema>;

export type DatasetParseChunkScanCursor = {
  createdAt: Date;
  id: string;
};

export type DatasetParseChunkBatchScope = {
  teamId: string;
  datasetId: string;
  collectionId: string;
  parseRunId: string;
  trainingRunId?: string;
  cursor: DatasetParseChunkScanCursor;
};

export type DatasetParseChunkPromotionBatch = {
  items: DatasetParseChunkDTO[];
  hasMore: boolean;
};

export type DatasetParseChunkDeleteScope = {
  teamId?: string;
  datasetId?: string;
  datasetIds?: readonly string[];
  collectionId?: string;
  collectionIds?: readonly string[];
};

/** `dataset_parse_chunks` 暂存分块仓储契约（物理隔离未转正分块，零污染正式表热查询）。 */
export type DatasetParseChunkRepository = {
  /** 批量写入一页暂存分块，仅返回成功写入条数以降低百万分块场景的序列化与 GC 开销。 */
  createMany: (
    params: { items: readonly CreateDatasetParseChunkWriteInput[] } & DbWriteOptions
  ) => Promise<number>;

  /** 按 `seq` 升序读取指定提交批次的一页暂存分块（支持条数与字节预算双控），并通过多探 1 条精确判定是否末页。 */
  listBatchForPromotion: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    parseRunId: string;
    limit: number;
    maxBytes?: number;
    tx?: DbSession;
  }) => Promise<DatasetParseChunkPromotionBatch>;

  /** 统计指定提交批次当前剩余的暂存分块数量（复用联合索引，用于同步清旧前置完整性校验）。 */
  countByParseRun: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    parseRunId: string;
    tx?: DbSession;
  }) => Promise<number>;

  /** 在搬运事务内按 ID 集合精确删除已转正的暂存分块。 */
  deleteByIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      parseRunId: string;
      ids: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按批次分页删除指定未提交或已废弃的暂存批次（单次最多删除 `limit` 条）。 */
  deleteBatchByParseRun: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      parseRunId: string;
      limit?: number;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按集合/知识库范围分页删除暂存分块，避免大集合清理拖垮单次数据库操作。 */
  deleteBatchByScope: (
    params: {
      scope: DatasetParseChunkDeleteScope;
      limit?: number;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 查找早于 `before` 且位于稳定游标 `after` 之后、不在排除列表中的最老暂存批次，供定时孤儿回收按提交状态判定后清理。 */
  findExpiredBatchScope: (params: {
    before: Date;
    after?: DatasetParseChunkScanCursor;
    excludeParseRunIds?: readonly string[];
    tx?: DbSession;
  }) => Promise<DatasetParseChunkBatchScope | null>;
};
