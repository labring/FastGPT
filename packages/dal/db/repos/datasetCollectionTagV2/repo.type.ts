import { z } from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionTagTypeReadSchema,
  DatasetCollectionTagTypeWriteSchema
} from '@fastgpt/global/core/dataset/type';
import type { DbReadOptions, DbWriteOptions } from '../../types';
import { nullishToDefault } from '../../parse';

const LegacyTagOptionsReadSchema = z.preprocess((val) => {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }
  return val;
}, z.array(z.string()).optional());

/**
 * `dataset_collection_tags_v2` 全字段读模型（读宽写严）：
 * 兼容历史缺少 `tagType`/`fromMigration`、未知 `tagType` 或 `options: null` / 非空字符串脏数据的存量文档。
 */
export const DatasetCollectionTagV2ReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  datasetId: EntityIdSchema,
  tag: z.string(),
  tagType: nullishToDefault(
    DatasetCollectionTagTypeReadSchema,
    DatasetCollectionTagTypeEnum.string
  ),
  options: LegacyTagOptionsReadSchema,
  fromMigration: nullishToDefault(z.boolean(), false)
});
export type DatasetCollectionTagV2Record = z.infer<typeof DatasetCollectionTagV2ReadSchema>;

/** 集合标签展示解析用的窄投影读模型（仅含标签 ID 与名称）。 */
export const DatasetCollectionTagV2NameReadSchema = DatasetCollectionTagV2ReadSchema.pick({
  _id: true,
  tag: true
});
export type DatasetCollectionTagV2NameRecord = z.infer<typeof DatasetCollectionTagV2NameReadSchema>;

/** 标签类型校验用的窄投影读模型（仅含标签 ID 与类型）。 */
export const DatasetCollectionTagV2TypeReadSchema = DatasetCollectionTagV2ReadSchema.pick({
  _id: true,
  tagType: true
});
export type DatasetCollectionTagV2TypeRecord = z.infer<typeof DatasetCollectionTagV2TypeReadSchema>;

/** 检索过滤条件解析用的窄投影读模型。 */
export const DatasetCollectionTagV2FilterReadSchema = DatasetCollectionTagV2ReadSchema.pick({
  _id: true,
  datasetId: true,
  tag: true,
  tagType: true,
  fromMigration: true
});
export type DatasetCollectionTagV2FilterRecord = z.infer<
  typeof DatasetCollectionTagV2FilterReadSchema
>;

/** 单条标签创建契约。 */
export const DatasetCollectionTagV2CreateSchema = z.object({
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  tag: z.string().trim().min(1),
  tagType: DatasetCollectionTagTypeWriteSchema.optional(),
  options: z.array(z.string()).optional(),
  fromMigration: z.boolean().optional()
});
export type DatasetCollectionTagV2CreateItem = z.input<typeof DatasetCollectionTagV2CreateSchema>;
export type CreateDatasetCollectionTagV2Input = DatasetCollectionTagV2CreateItem & DbWriteOptions;

/** 批量标签创建契约。 */
export const DatasetCollectionTagV2CreateManySchema = z.object({
  items: z.array(DatasetCollectionTagV2CreateSchema)
});
export type CreateManyDatasetCollectionTagsV2Input = z.input<
  typeof DatasetCollectionTagV2CreateManySchema
> &
  DbWriteOptions;

/** 单条标签更新契约（支持更新名称及可选覆写预设选项）。 */
export const DatasetCollectionTagV2UpdateSchema = z.object({
  id: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  tag: z.string().trim().min(1),
  options: z.array(z.string()).optional()
});
export type UpdateDatasetCollectionTagV2Input = z.input<typeof DatasetCollectionTagV2UpdateSchema> &
  DbWriteOptions;

/** 向 `array` 类型标签（或迁移承载记录）追加去重预设选项的契约。 */
export const DatasetCollectionTagV2AddOptionsSchema = z.object({
  id: EntityIdStringSchema,
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  options: z.array(z.string())
});
export type AddDatasetCollectionTagV2OptionsInput = z.input<
  typeof DatasetCollectionTagV2AddOptionsSchema
> &
  DbWriteOptions;

export type FindDatasetCollectionTagV2ByIdInput = {
  id: string;
  teamId: string;
  datasetId: string;
} & DbReadOptions;

export type FindDatasetCollectionTagV2ByNameInput = {
  teamId: string;
  datasetId: string;
  tag: string;
  excludeId?: string;
} & DbReadOptions;

export type FindDatasetCollectionTagV2MigrationCarrierInput = {
  teamId: string;
  datasetId: string;
} & DbReadOptions;

export type ListDatasetCollectionTagsV2ByDatasetInput = {
  teamId: string;
  datasetId: string;
} & DbReadOptions;

/**
 * 受限目录读取结果。
 * `rows` 为解析后的标签定义行（最多 `limit` 行）；
 * `exceeded` 由实现在解析之前按原始行数判定：脏行同样占用读取额度并计入原始行数，
 * 解析后不进入 `rows`；
 * 原始行数已超过 `limit` 时为 true，调用方据此直接降级为无过滤。
 * 空作用域与非法 ID 返回 `{ rows: [], exceeded: false }`。
 */
export type ListDatasetCollectionTagsV2ForCatalogResult = {
  rows: DatasetCollectionTagV2Record[];
  exceeded: boolean;
};

/**
 * 按规模限制读取标签目录（自动标签过滤构造目录专用）。
 * `limit` 为最多返回的标签定义行数，`maxOptions` 为单个标签最多返回的选项数；
 * 实现需内部多读一条用于判定原始行数是否超限，调用方按 `exceeded` 直接降级。
 * 读取按作用域内唯一的 `tag` 升序，便于命中 `(teamId, datasetId, tag)` 复合索引早停；
 * 本集合无软删字段；事务可选，传入时按会话方言校验。
 */
export type ListDatasetCollectionTagsV2ForCatalogInput = {
  teamId: string;
  datasetId: string;
  limit: number;
  maxOptions: number;
} & DbReadOptions;

export type FindDatasetCollectionTagsV2ByNamesInput = {
  teamId: string;
  datasetId: string;
  tags: readonly string[];
} & DbReadOptions;

export type FindDatasetCollectionTagsV2ByIdsInput = {
  teamId: string;
  datasetId: string;
  ids: readonly string[];
  tagType?: DatasetCollectionTagTypeEnum;
} & DbReadOptions;

export type FindDatasetCollectionTagV2NamesByDatasetAndIdsInput = {
  teamId?: string;
  datasetId: string;
  ids: readonly string[];
} & DbReadOptions;

export type FindDatasetCollectionTagsV2ForFilterInput = {
  teamId: string;
  datasetIds: readonly string[];
  tags: readonly string[];
  includeMigrationCarrier?: boolean;
} & DbReadOptions;

export type DeleteDatasetCollectionTagV2ByIdInput = {
  id: string;
  teamId: string;
  datasetId: string;
} & DbWriteOptions;

export type DeleteDatasetCollectionTagsV2ByIdsInput = {
  teamId: string;
  datasetId: string;
  ids: readonly string[];
} & DbWriteOptions;

export type DeleteDatasetCollectionTagsV2ByDatasetsInput = {
  teamId: string;
  datasetIds: readonly string[];
} & DbWriteOptions;

/**
 * 知识库新版集合标签（`dataset_collection_tags_v2`）领域仓储接口。
 * 与旧版 `datasetCollectionTag` 仓储严格隔离，不产生任何跨仓依赖。
 */
export type DatasetCollectionTagV2Repository = {
  /** 按 `_id` + `(teamId, datasetId)` 查询单条标签定义。 */
  findById: (
    input: FindDatasetCollectionTagV2ByIdInput
  ) => Promise<DatasetCollectionTagV2Record | null>;

  /** 按 `(teamId, datasetId, tag)` 精确查找标签定义，可选排除指定 `_id`（重命名判重用）。 */
  findByName: (
    input: FindDatasetCollectionTagV2ByNameInput
  ) => Promise<DatasetCollectionTagV2Record | null>;

  /** 查找指定知识库下 `fromMigration: true` 的旧标签承载记录。 */
  findMigrationCarrier: (
    input: FindDatasetCollectionTagV2MigrationCarrierInput
  ) => Promise<DatasetCollectionTagV2Record | null>;

  /** 列出指定知识库下全部标签定义（按 `_id` 升序）。 */
  listByDataset: (
    input: ListDatasetCollectionTagsV2ByDatasetInput
  ) => Promise<DatasetCollectionTagV2Record[]>;

  /**
   * 按行数与选项规模限制读取标签目录（自动标签过滤构造目录专用）。
   * 可选方法：当前仅 Mongo 实现，调用方必须显式做能力检测，
   * 缺失时安全降级为 `listByDataset` 全量读取并自行按解析后条数判定超限。
   * 实现约定：按作用域内唯一的 `tag` 升序读取并内部多读一条判定原始行数超限；
   * 空作用域与非法 ID 返回 `{ rows: [], exceeded: false }`；本集合无软删字段；事务可选。
   */
  listForCatalog?: (
    input: ListDatasetCollectionTagsV2ForCatalogInput
  ) => Promise<ListDatasetCollectionTagsV2ForCatalogResult>;

  /** 按标签名称集合批量查询标签定义。 */
  findByNames: (
    input: FindDatasetCollectionTagsV2ByNamesInput
  ) => Promise<DatasetCollectionTagV2Record[]>;

  /** 按标签 ID 集合查询标签定义，可选按 `tagType` 过滤。 */
  findByIds: (
    input: FindDatasetCollectionTagsV2ByIdsInput
  ) => Promise<DatasetCollectionTagV2Record[]>;

  /** 按标签 ID 集合查询标签 `_id` 与 `tagType`（写前校验与 append 类型校验专用）。 */
  findTypesByIds: (
    input: FindDatasetCollectionTagsV2ByIdsInput
  ) => Promise<DatasetCollectionTagV2TypeRecord[]>;

  /** 在指定知识库下按标签 ID 集合查询标签 `_id` 与名称（集合标签展示解析专用）。 */
  findNamesByDatasetAndIds: (
    input: FindDatasetCollectionTagV2NamesByDatasetAndIdsInput
  ) => Promise<DatasetCollectionTagV2NameRecord[]>;

  /** 跨知识库按标签名与可选迁移承载标记查询标签定义（检索过滤解析专用）。 */
  findForCollectionFilter: (
    input: FindDatasetCollectionTagsV2ForFilterInput
  ) => Promise<DatasetCollectionTagV2FilterRecord[]>;

  /** 创建单条标签定义；唯一键 `(teamId, datasetId, tag)` 冲突时抛出 `DbUniqueConflictError`。 */
  create: (input: CreateDatasetCollectionTagV2Input) => Promise<DatasetCollectionTagV2Record>;

  /** 批量创建标签定义；唯一键冲突时抛出 `DbUniqueConflictError`，返回实际写入条数。 */
  createMany: (input: CreateManyDatasetCollectionTagsV2Input) => Promise<number>;

  /** 按 `_id` + `(teamId, datasetId)` 更新标签名及可选预设选项；唯一键冲突时抛出 `DbUniqueConflictError`。 */
  updateById: (input: UpdateDatasetCollectionTagV2Input) => Promise<boolean>;

  /** 向已有标签原子追加去重预设选项（兼容历史 `options: null` 脏数据）。 */
  addOptions: (input: AddDatasetCollectionTagV2OptionsInput) => Promise<boolean>;

  /** 按 `_id` + `(teamId, datasetId)` 删除单条标签定义。 */
  deleteById: (input: DeleteDatasetCollectionTagV2ByIdInput) => Promise<boolean>;

  /** 按 `(teamId, datasetId)` 与 ID 列表分片批量删除标签定义。 */
  deleteByIds: (input: DeleteDatasetCollectionTagsV2ByIdsInput) => Promise<number>;

  /** 按团队与知识库 ID 列表分片批量删除标签定义（知识库删除清理专用）。 */
  deleteByDatasets: (input: DeleteDatasetCollectionTagsV2ByDatasetsInput) => Promise<number>;
};
