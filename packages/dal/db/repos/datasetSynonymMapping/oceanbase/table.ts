import type { ColumnType } from 'kysely';

export const DatasetSynonymMappingTableName = 'dataset_synonym_mappings';
export const DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_TERM_KEY = 'fg_ds_syn_map_team_ds_ver_term';
export const DATASET_SYNONYM_MAPPING_TEAM_DATASET_VER_LMID_KEY = 'fg_ds_syn_map_team_ds_ver_lmid';

export type DatasetSynonymMappingOceanBaseRow = {
  _id: string;
  logical_mapping_id: string;
  team_id: string;
  dataset_id: string;
  synonym_file_id: string;
  file_version: number | string;
  standardized_term: string;
  normalized_standardized_term: string;
  synonym_terms: ColumnType<unknown, string | null | undefined, string | null>;
  normalized_synonym_terms: ColumnType<unknown, string | null | undefined, string | null>;
  all_terms: string;
  fingerprint: string;
  create_time: Date;
  update_time: Date;
};

export type DatasetSynonymMappingDatabase = {
  dataset_synonym_mappings: DatasetSynonymMappingOceanBaseRow;
};

/**
 * `dataset_synonym_mappings` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名；
 * 保留 `(team_id, dataset_id, file_version, ...)` 双唯一索引的最左前缀覆盖，不重复声明冗余前缀索引。
 */
export const DATASET_SYNONYM_MAPPING_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_synonym_mappings\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`logical_mapping_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`synonym_file_id\` VARCHAR(24) NOT NULL,
  \`file_version\` INT NOT NULL,
  \`standardized_term\` VARCHAR(512) NOT NULL,
  \`normalized_standardized_term\` VARCHAR(512) NOT NULL,
  \`synonym_terms\` JSON NULL,
  \`normalized_synonym_terms\` JSON NULL,
  \`all_terms\` MEDIUMTEXT NOT NULL,
  \`fingerprint\` VARCHAR(128) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_syn_map_team_ds_ver_term\` (\`team_id\`, \`dataset_id\`, \`file_version\`, \`normalized_standardized_term\`),
  UNIQUE KEY \`fg_ds_syn_map_team_ds_ver_lmid\` (\`team_id\`, \`dataset_id\`, \`file_version\`, \`logical_mapping_id\`),
  KEY \`fg_ds_syn_map_team_file\` (\`team_id\`, \`synonym_file_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
