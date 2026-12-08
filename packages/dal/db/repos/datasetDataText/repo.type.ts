import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

export const MAX_DATASET_DATA_TEXT_SEARCH_LIMIT = 10_000;

/** DatasetDataText 读路径归一化基准 Schema（兼容历史缺失或 `null` 的 `fullTextToken`）。 */
export const DatasetDataTextDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  datasetId: EntityIdSchema,
  collectionId: EntityIdSchema,
  dataId: EntityIdSchema,
  fullTextToken: nullishToDefault(z.string(), '')
});
export type DatasetDataTextDomainDTO = z.infer<typeof DatasetDataTextDomainReadSchema>;

/** 全文检索窄返回契约：仅投影命中所需的 `dataId`、`collectionId` 与相关度 `score`。 */
export const DatasetDataTextSearchHitReadSchema = z.object({
  dataId: EntityIdSchema,
  collectionId: EntityIdSchema,
  score: nullishToDefault(z.number().finite(), 0)
});
export type DatasetDataTextSearchHitDTO = z.infer<typeof DatasetDataTextSearchHitReadSchema>;

/** 批量幂等 upsert 写入契约（按 `dataId` 覆写分词与归属作用域）。 */
export const UpsertDatasetDataTextWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  collectionId: EntityIdStringSchema,
  dataId: EntityIdStringSchema,
  fullTextToken: z.string()
});
export type UpsertDatasetDataTextWriteInput = z.input<typeof UpsertDatasetDataTextWriteSchema>;

export type DatasetDataTextRepository = {
  /** 按团队、知识库与可选集合白名单/黑名单执行全文检索，返回按相关度与 `_id` 稳定排序的窄命中结果。 */
  search: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      searchText: string;
      limit: number;
      forbidCollectionIds?: readonly string[];
      filterCollectionIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataTextSearchHitDTO[]>;
  /** 按 `dataId` 分片幂等批量 upsert 全文分词记录（活跃事务内强制有序写入）。 */
  upsertMany: (
    params: { items: readonly UpsertDatasetDataTextWriteInput[] } & DbWriteOptions
  ) => Promise<void>;
  /** 按 `dataId` 删除对应全文分词记录。 */
  deleteByDataId: (params: { dataId: string } & DbWriteOptions) => Promise<number>;
  /** 按 `teamId` 与 `datasetIds` 逐库删除全文分词记录。 */
  deleteByDatasetIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  /** 按 `teamId`、`datasetIds` 与 `collectionIds` 分片删除全文分词记录。 */
  deleteByCollectionIds: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      collectionIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
  /** 清空整个 `dataset_data_texts` 兼容集合（用于迁移完成后的全量清理）。 */
  clearAll: (params?: DbWriteOptions) => Promise<number>;
};
