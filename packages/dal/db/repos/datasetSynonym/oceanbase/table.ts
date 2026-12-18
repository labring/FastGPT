import type { ColumnType } from 'kysely';

export const DatasetSynonymTableName = 'dataset_synonyms';
export const DATASET_SYNONYM_TEAM_DATASET_KEY = 'fg_ds_synonym_team_ds';

export type DatasetSynonymOceanBaseRow = {
  _id: string;
  team_id: string;
  dataset_id: string;
  file_name: string | null;
  size: number | string | null;
  upload_time: Date | null;
  uploader_id: string | null;
  version: number | string;
  enabled: number | null;
  empty_versions: ColumnType<unknown, string | null | undefined, string | null>;
  schema_version: number | string | null;
  update_time: Date;
};

export type DatasetSynonymDatabase = {
  dataset_synonyms: DatasetSynonymOceanBaseRow;
};

/**
 * `dataset_synonyms` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const DATASET_SYNONYM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_synonyms\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`file_name\` VARCHAR(512) NULL,
  \`size\` BIGINT NULL,
  \`upload_time\` DATETIME(3) NULL,
  \`uploader_id\` VARCHAR(24) NULL,
  \`version\` INT NOT NULL,
  \`enabled\` TINYINT(1) NULL,
  \`empty_versions\` JSON NULL,
  \`schema_version\` INT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_synonym_team_ds\` (\`team_id\`, \`dataset_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
