import type { ColumnType, Selectable } from 'kysely';

export const DatasetQaTrainingTableName = 'dataset_qa_trainings';

export type DatasetQaTrainingOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  dataset_id: string;
  collection_id: string;
  q: string | null;
  chunk_index: number | null;
  data_metadata: ColumnType<unknown, string | null, string | null>;
  status: string | null;
  error_msg: string | null;
  create_time: Date | null;
  update_time: Date | null;
};

export type DatasetQaTrainingSelectableRow = Selectable<DatasetQaTrainingOceanBaseRow>;

export type DatasetQaTrainingDatabase = {
  dataset_qa_trainings: DatasetQaTrainingOceanBaseRow;
};

/**
 * `dataset_qa_trainings` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 与 `DATETIME(3)`，保持与 MongoDB 区分大小写等值及毫秒时间精度一致；
 * - `q` 与 `error_msg` 使用 `MEDIUMTEXT` 避免 64KB 截断，`chunk_index` 使用 `DOUBLE` 保持与 Mongo Number 等价；
 * - 托管索引统一以 `fg_` 命名（<= 63 ASCII 字节），无 TTL 自动删除。
 */
export const DATASET_QA_TRAINING_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_qa_trainings\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`q\` MEDIUMTEXT NULL,
  \`chunk_index\` DOUBLE NULL DEFAULT 0,
  \`data_metadata\` JSON NULL,
  \`status\` VARCHAR(64) NULL DEFAULT 'active',
  \`error_msg\` MEDIUMTEXT NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_dqt_scope_status_chunk_id\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`status\`, \`chunk_index\`, \`_id\`),
  KEY \`fg_dqt_ds_col_id\` (\`dataset_id\`, \`collection_id\`, \`_id\`),
  KEY \`fg_dqt_col_id\` (\`collection_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
