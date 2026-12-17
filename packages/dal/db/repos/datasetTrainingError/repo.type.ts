import z from 'zod';
import { EntityIdSchema, type EntityId } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetCollectionTrainingPausedStatusSchema } from '@fastgpt/global/core/dataset/type';
import {
  TolerantDraftIndexesReadSchema,
  TolerantImageDescMapReadSchema,
  TolerantMetadataReadSchema
} from '../datasetData/repo.type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';

export const MAX_DATASET_TRAINING_ERROR_PAGE_LIMIT = 500;

/** 训练异常列表的集合来源字段（DAL 专属 ReadSchema，统一使用 `EntityIdSchema` 并兼容存量 null）。 */
export const DatasetTrainingErrorCollectionReadSchema = z.object({
  _id: EntityIdSchema,
  name: z.string(),
  type: z.enum(DatasetCollectionTypeEnum),
  fileId: optionalNullToUndefined(z.string()),
  rawLink: optionalNullToUndefined(z.string()),
  externalFileId: optionalNullToUndefined(z.string()),
  externalFileUrl: optionalNullToUndefined(z.string()),
  apiFileId: optionalNullToUndefined(z.string())
});
export type DatasetTrainingErrorCollectionDTO = z.infer<
  typeof DatasetTrainingErrorCollectionReadSchema
>;

/**
 * 训练异常工作项 DAL ReadSchema（脱离已弃用 `DatasetTrainingSchema` 的 `z.coerce.date()`，
 * 严格使用 `EntityIdSchema` + `PersistedDateSchema`，并输出结构化 `pausedStatus` 标记由 Service 层映射文案）。
 */
export const DatasetTrainingErrorItemReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  datasetId: EntityIdSchema,
  collectionId: EntityIdSchema,
  expireAt: PersistedDateSchema,
  lockTime: PersistedDateSchema,
  mode: z.enum(TrainingModeEnum),
  dataId: optionalNullToUndefined(EntityIdSchema),
  q: nullishToDefault(z.string(), () => ''),
  a: nullishToDefault(z.string(), () => ''),
  imageId: optionalNullToUndefined(z.string()),
  imageDescMap: TolerantImageDescMapReadSchema,
  dataMetadata: TolerantMetadataReadSchema,
  chunkIndex: nullishToDefault(z.number(), () => 0),
  indexSize: optionalNullToUndefined(z.number()),
  weight: nullishToDefault(z.number(), () => 0),
  indexes: TolerantDraftIndexesReadSchema.transform((val) => val ?? []),
  retryCount: nullishToDefault(z.number(), () => 0),
  errorMsg: optionalNullToUndefined(z.string()),
  billId: optionalNullToUndefined(z.string()),
  userId: optionalNullToUndefined(EntityIdSchema),
  /** 若因集合处于额度暂停态而呈现阻塞状态（非显式处理失败），透出对应暂停原因；由领域 Service 负责映射国际化提示文案。 */
  pausedStatus: optionalNullToUndefined(DatasetCollectionTrainingPausedStatusSchema)
});
export type DatasetTrainingErrorItemDTO = z.infer<typeof DatasetTrainingErrorItemReadSchema>;

/** 调用方提供已授权的集合范围，同时传入单集合与集合列表时取交集。 */
export type DatasetTrainingErrorScope = {
  teamId: EntityId;
  datasetId: EntityId;
  collectionId?: EntityId;
  collectionIds?: readonly EntityId[];
};

/**
 * 训练异常分页查询入参。
 *
 * 注：底层跨集合聚合依赖 MongoDB `$unionWith`（MongoDB 明确禁止在多文档事务内执行，错误码 263），
 * 因此本只读 CQRS 视图契约不接受事务会话 `tx`，仅保留只读副本路由选项。
 */
export type DatasetTrainingErrorPageInput = {
  scope: DatasetTrainingErrorScope;
  offset: number;
  limit: number;
  useReadReplica?: boolean;
};

export type DatasetTrainingErrorCollectionPageInput = DatasetTrainingErrorPageInput & {
  itemLimit: number;
};

export type DatasetTrainingErrorCollectionPage = {
  list: {
    collection: DatasetTrainingErrorCollectionDTO;
    items: DatasetTrainingErrorItemDTO[];
    errorCount: number;
  }[];
  total: number;
};

/** 跨集合只读 CQRS 仓储：查询最终失败或欠费阻塞的训练项（文档解析、QA 原文与分块；非事务只读聚合）。 */
export type DatasetTrainingErrorRepository = {
  hasErrors: (
    scope: DatasetTrainingErrorScope,
    options?: { useReadReplica?: boolean }
  ) => Promise<boolean>;
  getItemPage: (input: DatasetTrainingErrorPageInput) => Promise<{
    items: DatasetTrainingErrorItemDTO[];
    total: number;
  }>;
  getCollectionPage: (
    input: DatasetTrainingErrorCollectionPageInput
  ) => Promise<DatasetTrainingErrorCollectionPage>;
};
