import type { ColumnType } from 'kysely';

export const DatasetCollectionTagV2TableName = 'dataset_collection_tags_v2';
export const DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY = 'fg_ds_tag_v2_team_ds_tag';

export type DatasetCollectionTagV2OceanBaseRow = {
  _id: string;
  team_id: string;
  dataset_id: string;
  tag: string;
  tag_type: string | null;
  options: ColumnType<unknown, string | null | undefined, string | null>;
  from_migration: number | null;
};

export type DatasetCollectionTagV2Database = {
  dataset_collection_tags_v2: DatasetCollectionTagV2OceanBaseRow;
};

/**
 * `dataset_collection_tags_v2` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_collection_tags_v2\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`tag\` VARCHAR(512) NOT NULL,
  \`tag_type\` VARCHAR(32) NULL,
  \`options\` JSON NULL,
  \`from_migration\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_tag_v2_team_ds_tag\` (\`team_id\`, \`dataset_id\`, \`tag\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
