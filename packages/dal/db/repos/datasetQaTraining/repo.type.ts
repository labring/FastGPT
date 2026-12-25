import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  DatasetDataSystemPageRangeSchema,
  TolerantSystemPageRangeReadSchema
} from '@fastgpt/global/core/dataset/pageRange';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

export const MAX_DATASET_QA_TRAINING_LIST_LIMIT = 10_000;

const DATASET_QA_TRAINING_STATUSES = ['active', 'error'] as const;

export const DatasetQaTrainingStatusSchema = strictEnum(DATASET_QA_TRAINING_STATUSES, {
  reason: 'QA 训练任务状态控制调度查询与写路径状态机，不可静默降级'
});
export type DatasetQaTrainingStatus = z.infer<typeof DatasetQaTrainingStatusSchema>;

export const DatasetQaTrainingStatusReadSchema = fallbackEnum(DATASET_QA_TRAINING_STATUSES);

/** DatasetQaTraining 读路径归一化基准 Schema（严格使用 `PersistedDateSchema` 与 `nullishToDefault`；未知状态降级为 `unknown`；省略缺省未定义键以对齐 Mongo 文档形态）。 */
export const DatasetQaTrainingDomainReadSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    tmbId: EntityIdSchema,
    datasetId: EntityIdSchema,
    collectionId: EntityIdSchema,
    q: nullishToDefault(z.string(), () => ''),
    chunkIndex: nullishToDefault(z.number(), () => 0),
    dataMetadata: optionalNullToUndefined(z.record(z.string(), z.any())),
    systemPageRange: TolerantSystemPageRangeReadSchema,
    status: nullishToDefault(DatasetQaTrainingStatusReadSchema, 'active'),
    errorMsg: optionalNullToUndefined(z.string()),
    createTime: optionalNullToUndefined(PersistedDateSchema),
    updateTime: optionalNullToUndefined(PersistedDateSchema)
  })
  .transform((row) => ({
    _id: row._id,
    teamId: row.teamId,
    tmbId: row.tmbId,
    datasetId: row.datasetId,
    collectionId: row.collectionId,
    q: row.q,
    chunkIndex: row.chunkIndex,
    ...omitUndefinedFields({ dataMetadata: row.dataMetadata }),
    ...omitUndefinedFields({ systemPageRange: row.systemPageRange }),
    status: row.status,
    ...omitUndefinedFields({
      errorMsg: row.errorMsg,
      createTime: row.createTime,
      updateTime: row.updateTime
    })
  }));
export type DatasetQaTrainingDomainDTO = z.infer<typeof DatasetQaTrainingDomainReadSchema>;

export const CreateDatasetQaTrainingWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  collectionId: EntityIdStringSchema,
  q: z.string().optional(),
  chunkIndex: z.number().optional(),
  dataMetadata: z.record(z.string(), z.any()).optional(),
  systemPageRange: DatasetDataSystemPageRangeSchema.optional(),
  status: DatasetQaTrainingStatusSchema.optional(),
  errorMsg: z.string().optional()
});
export type CreateDatasetQaTrainingWriteInput = z.input<typeof CreateDatasetQaTrainingWriteSchema>;

export const DatasetQaTrainingCountsReadSchema = z.object({
  _id: EntityIdSchema,
  activeCount: z.number(),
  finalErrorCount: z.number()
});
export type DatasetQaTrainingCounts = z.infer<typeof DatasetQaTrainingCountsReadSchema>;

export type DatasetQaTrainingScope = {
  teamId: string;
  datasetId: string;
  collectionId: string;
};

/** 批量删除范围约束：至少指定一个租户/知识库/集合条件，在类型层面阻断空过滤全表删除。 */
export type DatasetQaTrainingDeleteScope =
  | {
      teamId: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds: readonly string[];
    };

export type DatasetQaTrainingRepository = {
  findById: (params: {
    id: string;
    scope?: Partial<DatasetQaTrainingScope>;
    tx?: DbSession;
  }) => Promise<DatasetQaTrainingDomainDTO | null>;
  findOneEditable: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId: string;
    includeActive?: boolean;
    tx?: DbSession;
  }) => Promise<DatasetQaTrainingDomainDTO | null>;
  list: (params: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    sort?: 'chunkOrder' | 'idAsc';
    limit?: number;
    tx?: DbSession;
  }) => Promise<DatasetQaTrainingDomainDTO[]>;
  exists: (params: {
    id?: string;
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    excludedCollectionIds?: readonly string[];
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }) => Promise<boolean>;
  count: (params: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }) => Promise<number>;
  countByCollections: (params: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    useReadReplica?: boolean;
    tx?: DbSession;
  }) => Promise<DatasetQaTrainingCounts[]>;
  createMany: (params: {
    items: readonly CreateDatasetQaTrainingWriteInput[];
    tx?: DbSession;
  }) => Promise<DatasetQaTrainingDomainDTO[]>;
  markFailed: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    errorMsg: string;
    tx?: DbSession;
  }) => Promise<boolean>;
  retryMany: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    includeActive?: boolean;
    edit?: { q?: string; chunkIndex?: number };
    /** 仅当 q 确实变化时为 true（原样确认/只改序号必须保留页码定位）。 */
    clearPageRange?: boolean;
    tx?: DbSession;
  }) => Promise<number>;
  deleteOne: (params: {
    id: string;
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }) => Promise<number>;
  deleteMany: (
    params: DatasetQaTrainingDeleteScope & { tx?: DbSession; batchSize?: number }
  ) => Promise<number>;
};
