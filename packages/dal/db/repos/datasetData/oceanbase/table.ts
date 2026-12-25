import type { ColumnType, Selectable } from 'kysely';

export const DatasetDataTableName = 'dataset_datas';
export const DatasetDataIndexTableName = 'dataset_data_indexes';

/** `dataset_datas.indexes_state` 三态编码：无损区分历史缺失、显式 `null` 与数组（含空数组）。 */
export const DATASET_DATA_INDEXES_STATE = {
  missing: 0,
  null: 1,
  array: 2
} as const;

export type DatasetDataOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  dataset_id: string;
  collection_id: string;
  q: string | null;
  a: string | null;
  image_id: string | null;
  image_desc_map: ColumnType<unknown, string | null, string | null>;
  metadata: ColumnType<unknown, string | null, string | null>;
  history: ColumnType<unknown, string | null, string | null>;
  oldest_history_time: Date | null;
  draft_indexes: ColumnType<unknown, string | null, string | null>;
  create_time: Date | null;
  update_time: Date | null;
  update_time_is_null: number;
  chunk_index: number | null;
  index_status: string | null;
  index_status_is_null: number;
  indexes_state: number;
  index_error: number | null;
  index_error_msg: string | null;
  training_index_size: number | null;
  synonym_version: number | null;
  synonym_rebuilding_version: number | null;
};

export type DatasetDataSelectableRow = Selectable<DatasetDataOceanBaseRow>;

export type DatasetDataIndexOceanBaseRow = {
  dataset_data_id: string;
  seq: number;
  team_id: string;
  dataset_id: string;
  collection_id: string;
  index_type: string;
  vector_id: Buffer;
  index_text: string;
};

export type DatasetDataIndexSelectableRow = Selectable<DatasetDataIndexOceanBaseRow>;

export type DatasetDataDatabase = {
  dataset_datas: DatasetDataOceanBaseRow;
  dataset_data_indexes: DatasetDataIndexOceanBaseRow;
};

/**
 * `dataset_datas` 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 将 `indexes[]` 热路径数组按 4-Signal 拆出至 ER 子表 `dataset_data_indexes`；
 * - 保留 `oldest_history_time` 标量索引列以加速带时间窗的历史引用与导出查询；
 * - 使用 `update_time_is_null` / `index_status_is_null` 区分历史显式 `null` 与缺失，`indexes_state`（0=缺失、1=null、2=数组）区分三态；
 * - `q`、`a`、`index_error_msg` 使用 `MEDIUMTEXT` 避免 64KB 截断；显式声明 `utf8mb4_bin` 与 `DATETIME(3)`。
 */
export const DATASET_DATA_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_datas\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`q\` MEDIUMTEXT NULL,
  \`a\` MEDIUMTEXT NULL,
  \`image_id\` VARCHAR(1024) NULL,
  \`image_desc_map\` JSON NULL,
  \`metadata\` JSON NULL,
  \`history\` JSON NULL,
  \`oldest_history_time\` DATETIME(3) NULL,
  \`draft_indexes\` JSON NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`update_time_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`chunk_index\` DOUBLE NULL DEFAULT 0,
  \`index_status\` VARCHAR(64) NULL,
  \`index_status_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`indexes_state\` TINYINT NOT NULL DEFAULT 2,
  \`index_error\` TINYINT(1) NULL,
  \`index_error_msg\` MEDIUMTEXT NULL,
  \`training_index_size\` DOUBLE NULL,
  \`synonym_version\` DOUBLE NULL,
  \`synonym_rebuilding_version\` DOUBLE NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_dd_scope_chunk_id\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`chunk_index\`, \`_id\`),
  KEY \`fg_dd_scope_status_err_id\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`index_status\`, \`index_error\`, \`_id\`),
  KEY \`fg_dd_team_ds_status_col\` (\`team_id\`, \`dataset_id\`, \`index_status\`, \`index_error\`, \`collection_id\`),
  KEY \`fg_dd_team_ds_syn\` (\`team_id\`, \`dataset_id\`, \`synonym_version\`, \`synonym_rebuilding_version\`),
  KEY \`fg_dd_update_time\` (\`update_time\`, \`_id\`),
  KEY \`fg_dd_ds_col_id\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`_id\`),
  KEY \`fg_dd_team_ds_id\` (\`team_id\`, \`dataset_id\`, \`_id\`),
  KEY \`fg_dd_col_id\` (\`collection_id\`, \`_id\`),
  KEY \`fg_dd_dataset_col\` (\`dataset_id\`, \`collection_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `dataset_data_indexes` ER 子表 DDL（承载 `indexes[]` 有序条目与向量 ID 反查索引）。
 *
 * - `vector_id` 使用 `VARBINARY(1024)` 逐字节精确比对（覆盖原 `VARCHAR(255)` 的 UTF-8 字节容量），
 *   同时消除 `utf8mb4_bin` `PAD SPACE` 尾空格误匹配与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const DATASET_DATA_INDEX_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_data_indexes\` (
  \`dataset_data_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`index_type\` VARCHAR(32) NOT NULL DEFAULT 'custom',
  \`vector_id\` VARBINARY(1024) NOT NULL,
  \`index_text\` MEDIUMTEXT NOT NULL,
  PRIMARY KEY (\`dataset_data_id\`, \`seq\`),
  KEY \`fg_ddi_scope_vec\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`vector_id\`, \`dataset_data_id\`),
  KEY \`fg_ddi_scope_doc_vec\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`dataset_data_id\`, \`seq\`, \`vector_id\`),
  KEY \`fg_ddi_col_id\` (\`collection_id\`, \`dataset_data_id\`),
  KEY \`fg_ddi_dataset_col\` (\`dataset_id\`, \`collection_id\`, \`dataset_data_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
