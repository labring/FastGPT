import type { Generated } from 'kysely';

export const DatasetCollectionTagV2TableName = 'dataset_collection_tags_v2';
export const DatasetCollectionTagV2OptionTableName = 'dataset_collection_tag_v2_options';
export const DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY = 'fg_ds_tag_v2_team_ds_tag_hash';
export const DATASET_COLLECTION_TAG_V2_OPTION_TAG_HASH_KEY = 'fg_ds_tag_v2_opt_tag_hash';

export type DatasetCollectionTagV2OceanBaseRow = {
  _id: string;
  team_id: string;
  dataset_id: string;
  tag: string;
  tag_hash: Generated<string>;
  tag_type: string | null;
  from_migration: number | null;
};

export type DatasetCollectionTagV2OptionOceanBaseRow = {
  _id: string;
  team_id: string;
  dataset_id: string;
  tag_id: string;
  position: number | string;
  value: string;
  value_hash: Generated<string>;
};

export type DatasetCollectionTagV2Database = {
  dataset_collection_tags_v2: DatasetCollectionTagV2OceanBaseRow;
  dataset_collection_tag_v2_options: DatasetCollectionTagV2OptionOceanBaseRow;
};

/**
 * `dataset_collection_tags_v2` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 标签名使用 `MEDIUMTEXT` + 生成列 `tag_hash`（SHA-256）承载无长度截断的区分大小写唯一约束；
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的等值语义，托管索引以 `fg_` 命名。
 */
export const DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_collection_tags_v2\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`tag\` MEDIUMTEXT NOT NULL,
  \`tag_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`tag\`, 256)) STORED,
  \`tag_type\` VARCHAR(32) NULL,
  \`from_migration\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_tag_v2_team_ds_tag_hash\` (\`team_id\`, \`dataset_id\`, \`tag_hash\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `dataset_collection_tag_v2_options` 选项子表的 OceanBase 原生建表 DDL。
 *
 * 迁出无界累加的标签预设选项，以明文 `MEDIUMTEXT` 逐行存储避免单行 JSON 膨胀与标量二次解码；
 * 整组写入保留重复选项与原序，通过普通索引 `value_hash`（SHA-256）支撑 `addOptions` 在父行锁内增量查重，
 * 并由 `(tag_id, position, _id)` 索引维护保序读取。
 */
export const DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_collection_tag_v2_options\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(24) NOT NULL,
  \`position\` INT NOT NULL,
  \`value\` MEDIUMTEXT NOT NULL,
  \`value_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`value\`, 256)) STORED,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ds_tag_v2_opt_tag_hash\` (\`tag_id\`, \`value_hash\`),
  KEY \`fg_ds_tag_v2_opt_tag_pos\` (\`tag_id\`, \`position\`, \`_id\`),
  KEY \`fg_ds_tag_v2_opt_team_ds\` (\`team_id\`, \`dataset_id\`, \`tag_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
