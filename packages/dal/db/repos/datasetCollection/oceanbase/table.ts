import type { ColumnType, Generated, Selectable } from 'kysely';

export const DatasetCollectionTableName = 'dataset_collections';
export const DatasetCollectionTagValueTableName = 'dataset_collection_tag_values';
export const DatasetTrainingPauseTableName = 'dataset_training_pauses';

export const DATASET_COLLECTION_EXT_FILE_UNIQUE_KEY = 'fg_dc_ds_ext_file_hash';
export const DATASET_TRAINING_PAUSE_TEAM_KEY = 'fg_dataset_training_pause_team';

export type DatasetCollectionOceanBaseRow = {
  _id: string;
  parent_id: string | null;
  team_id: string;
  tmb_id: string;
  dataset_id: string;

  type: string;
  name: string;
  name_sort_key: ColumnType<Buffer | string | null, Buffer | null, Buffer | null>;
  tags_json: ColumnType<unknown, string | null, string | null>;

  create_time: Date | null;
  update_time: Date | null;

  file_id: string | null;
  chunk_image_prefix_id: string | null;
  raw_link: string | null;
  api_file_id: string | null;
  api_file_id_hash: Generated<string | null>;
  external_file_id: string | null;
  external_file_id_hash: Generated<string | null>;
  external_file_url: string | null;

  raw_text_length: number | null;
  hash_raw_text: string | null;
  parse_incomplete: number | null;

  metadata_json: ColumnType<unknown, string | null, string | null>;
  api_file_source_id_hash: Generated<string | null>;

  delete_time: Date | null;
  forbid: number | null;
  inherit_permission: number | null;

  custom_pdf_parse: number | null;
  api_file_parent_id: string | null;
  sync_children: number | null;

  training_status: string | null;
  training_paused_at: Date | null;
  training_revision: number | string | null;
  training_run_id: string | null;
  training_usage_id: string | null;
  training_parse_status: string | null;
  training_parse_run_id: string | null;
  training_parse_clear_before_promote: number | null;
  training_parse_next_promote_seq: number | string | null;
  training_parse_raw_text_s3_key: string | null;
  training_json: ColumnType<unknown, string | null, string | null>;

  training_type: string | null;
  chunk_trigger_type: string | null;
  chunk_trigger_min_size: number | null;
  data_enhance_collection_name: number | null;
  image_index: number | null;
  auto_indexes: number | null;
  index_prefix_title: number | null;
  chunk_setting_mode: string | null;
  chunk_split_mode: string | null;
  paragraph_chunk_ai_mode: string | null;
  paragraph_chunk_deep: number | null;
  paragraph_chunk_min_size: number | null;
  chunk_size: number | null;
  chunk_splitter: string | null;
  index_size: number | null;
  qa_prompt: string | null;
};

export type DatasetCollectionSelectableRow = Selectable<DatasetCollectionOceanBaseRow>;

export type DatasetCollectionTagValueOceanBaseRow = {
  _id: string;
  team_id: string;
  dataset_id: string;
  collection_id: string;
  entry_seq: number;
  tag_id: ColumnType<Buffer | string, Buffer, Buffer>;
  value_type: string;
  str_value: string | null;
  value_hash: Generated<string | null>;
  num_value: number | null;
  raw_value_json: ColumnType<unknown, string | null, string | null>;
};

export type DatasetTrainingPauseOceanBaseRow = {
  _id: string;
  team_id: string;
  status: string | null;
  paused_at: Date | null;
  version: number | string;
  gate_version: number | string;
};

export type DatasetCollectionDatabase = {
  dataset_collections: DatasetCollectionOceanBaseRow;
  dataset_collection_tag_values: DatasetCollectionTagValueOceanBaseRow;
  dataset_training_pauses: DatasetTrainingPauseOceanBaseRow;
};

/**
 * `dataset_collections` 主表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值比较与 24-hex 字典序；
 * - `external_file_id_hash` 为可空生成列 `IF(external_file_id IS NULL, NULL, SHA2(external_file_id, 256))`，
 *   利用 SQL `NULL != NULL` 1:1 复刻 Mongo 部分唯一索引 `{ externalFileId: { $exists: true } }`，同时杜绝超长截断与 `PAD SPACE` 尾空格误撞；
 * - 提取 `training_status`/`training_paused_at`/`training_revision`/`training_run_id`/`training_parse_*` 等标量列支撑 CAS 与暂停扫描索引，
 *   配合 `training_json` 完整保存 `runningItems` 与解析辅助载荷；
 * - `name_sort_key`（`VARBINARY(2048)`）用于按原始 UTF-8 字节序（NO-PAD，免疫 `NO_BACKSLASH_ESCAPES`）索引排序，
 *   由全部 5 条 `name` 写路径同步双写：`createMany`、`updateMetadataById`、`bulkRename`、
 *   `commitTrainingParseStaging`、`completeTrainingParse`；
 * - `tags_json` 完整保留原始标签数组形态与顺序，检索过滤与 `DISTINCT` 枚举由 ER 子表 `dataset_collection_tag_values` 承载。
 */
export const DATASET_COLLECTION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_collections\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(24) NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(32) NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`name_sort_key\` VARBINARY(2048) NULL,
  \`tags_json\` JSON NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`file_id\` VARCHAR(1024) NULL,
  \`chunk_image_prefix_id\` VARCHAR(128) NULL,
  \`raw_link\` MEDIUMTEXT NULL,
  \`api_file_id\` MEDIUMTEXT NULL,
  \`api_file_id_hash\` CHAR(64) GENERATED ALWAYS AS (IF(\`api_file_id\` IS NULL, NULL, SHA2(\`api_file_id\`, 256))) STORED,
  \`external_file_id\` MEDIUMTEXT NULL,
  \`external_file_id_hash\` CHAR(64) GENERATED ALWAYS AS (IF(\`external_file_id\` IS NULL, NULL, SHA2(\`external_file_id\`, 256))) STORED,
  \`external_file_url\` MEDIUMTEXT NULL,
  \`raw_text_length\` DOUBLE NULL,
  \`hash_raw_text\` VARCHAR(255) NULL,
  \`parse_incomplete\` TINYINT(1) NULL,
  \`metadata_json\` JSON NULL,
  \`api_file_source_id_hash\` CHAR(64) GENERATED ALWAYS AS (IF(JSON_TYPE(JSON_EXTRACT(\`metadata_json\`, '$.apiFileSourceId')) = 'STRING', SHA2(JSON_UNQUOTE(JSON_EXTRACT(\`metadata_json\`, '$.apiFileSourceId')), 256), NULL)) STORED,
  \`delete_time\` DATETIME(3) NULL,
  \`forbid\` TINYINT(1) NULL,
  \`inherit_permission\` TINYINT(1) NULL DEFAULT 1,
  \`custom_pdf_parse\` TINYINT(1) NULL,
  \`api_file_parent_id\` MEDIUMTEXT NULL,
  \`sync_children\` TINYINT(1) NULL,
  \`training_status\` VARCHAR(32) NULL,
  \`training_paused_at\` DATETIME(3) NULL,
  \`training_revision\` BIGINT NULL,
  \`training_run_id\` VARCHAR(128) NULL,
  \`training_usage_id\` VARCHAR(24) NULL,
  \`training_parse_status\` VARCHAR(32) NULL,
  \`training_parse_run_id\` VARCHAR(128) NULL,
  \`training_parse_clear_before_promote\` TINYINT(1) NULL,
  \`training_parse_next_promote_seq\` BIGINT NULL,
  \`training_parse_raw_text_s3_key\` VARCHAR(1024) NULL,
  \`training_json\` JSON NULL,
  \`training_type\` VARCHAR(64) NULL,
  \`chunk_trigger_type\` VARCHAR(64) NULL,
  \`chunk_trigger_min_size\` DOUBLE NULL,
  \`data_enhance_collection_name\` TINYINT(1) NULL,
  \`image_index\` TINYINT(1) NULL,
  \`auto_indexes\` TINYINT(1) NULL,
  \`index_prefix_title\` TINYINT(1) NULL,
  \`chunk_setting_mode\` VARCHAR(64) NULL,
  \`chunk_split_mode\` VARCHAR(64) NULL,
  \`paragraph_chunk_ai_mode\` VARCHAR(64) NULL,
  \`paragraph_chunk_deep\` DOUBLE NULL,
  \`paragraph_chunk_min_size\` DOUBLE NULL,
  \`chunk_size\` DOUBLE NULL,
  \`chunk_splitter\` MEDIUMTEXT NULL,
  \`index_size\` DOUBLE NULL,
  \`qa_prompt\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_dc_ds_ext_file_hash\` (\`dataset_id\`, \`external_file_id_hash\`),
  KEY \`fg_dc_pending_delete\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_dc_del_ds\` (\`delete_time\`, \`dataset_id\`, \`team_id\`),
  KEY \`fg_dc_team_file\` (\`team_id\`, \`file_id\`),
  KEY \`fg_dc_parent_utime\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`parent_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_dc_parent_name_sort\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`parent_id\`, \`name_sort_key\`, \`_id\`),
  KEY \`fg_dc_type_parent_inh\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`type\`, \`parent_id\`, \`inherit_permission\`, \`_id\`),
  KEY \`fg_dc_team_ds_ctime\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`create_time\`, \`_id\`),
  KEY \`fg_dc_team_ds_api_hash\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`api_file_id_hash\`),
  KEY \`fg_dc_team_ds_src_hash\` (\`team_id\`, \`dataset_id\`, \`delete_time\`, \`api_file_source_id_hash\`),
  KEY \`fg_dc_forbid\` (\`team_id\`, \`dataset_id\`, \`forbid\`, \`_id\`),
  KEY \`fg_dc_training_pause\` (\`training_status\`, \`training_paused_at\`, \`_id\`),
  KEY \`fg_dc_team_tmb_id\` (\`team_id\`, \`tmb_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_dc_team_train_id\` (\`team_id\`, \`training_status\`, \`delete_time\`, \`_id\`),
  KEY \`fg_dc_team_ds_train\` (\`team_id\`, \`dataset_id\`, \`training_status\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `dataset_collection_tag_values` ER 标签索引子表 DDL。
 *
 * - 通过 `entry_seq` 精确复刻 Mongo `$elemMatch` 同元素多值匹配语义（`arrayAll`）；
 * - `value_hash`（SHA-256）避免长标签值索引截断与 `PAD SPACE` 尾空格误判；
 * - 标量字符串与数组字符串元素均写入 `value_type = 'string'`，精确对齐 Mongo multikey `$type: 'string'` 行为。
 */
export const DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_collection_tag_values\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`entry_seq\` INT NOT NULL,
  \`tag_id\` VARBINARY(512) NOT NULL,
  \`value_type\` VARCHAR(16) NOT NULL,
  \`str_value\` MEDIUMTEXT NULL,
  \`value_hash\` CHAR(64) GENERATED ALWAYS AS (IF(\`str_value\` IS NULL, NULL, SHA2(\`str_value\`, 256))) STORED,
  \`num_value\` DOUBLE NULL,
  \`raw_value_json\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_dctv_team_ds_tag_val\` (\`team_id\`, \`dataset_id\`, \`tag_id\`, \`value_hash\`, \`collection_id\`),
  KEY \`fg_dctv_team_ds_tag_num\` (\`team_id\`, \`dataset_id\`, \`tag_id\`, \`value_type\`, \`num_value\`, \`collection_id\`),
  KEY \`fg_dctv_col_tag\` (\`collection_id\`, \`tag_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `dataset_training_pauses` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 仅在 OceanBase 存储方言下启用的集合域内部运行态协调表（不新建 MongoDB 集合或索引）：
 * 按团队主键持久化单条带版本暂停决定，`_id` 即团队 ID，`status + paused_at` 为活跃暂停决定（清除后置 NULL 并保留
 * `version` / `gate_version` 供恢复版本绑定与并发争用）；显式声明 `utf8mb4_bin`。
 */
export const DATASET_TRAINING_PAUSE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_training_pauses\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NULL,
  \`paused_at\` DATETIME(3) NULL,
  \`version\` BIGINT NOT NULL DEFAULT 0,
  \`gate_version\` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_dataset_training_pause_team\` (\`status\`, \`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
