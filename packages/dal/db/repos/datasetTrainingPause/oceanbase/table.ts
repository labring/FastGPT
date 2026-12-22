export const DatasetTrainingPauseTableName = 'dataset_training_pauses';
export const DATASET_TRAINING_PAUSE_TEAM_KEY = 'fg_dataset_training_pause_team';

export type DatasetTrainingPauseOceanBaseRow = {
  _id: string;
  team_id: string;
  status: string | null;
  paused_at: Date | null;
  version: number | string;
  gate_version: number | string;
};

export type DatasetTrainingPauseDatabase = {
  dataset_training_pauses: DatasetTrainingPauseOceanBaseRow;
};

/**
 * `dataset_training_pauses` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 按团队主键持久化单条带版本决定：`_id` 即团队 ID，`status + paused_at` 为活跃暂停决定（清除后置 NULL 并保留
 * `version` / `gate_version` 供恢复版本绑定与并发争用）；部分索引等价语义由 `status` 前导索引承载，
 * 显式声明 `utf8mb4_bin` 并与 MongoDB 部分索引 `fg_dataset_training_pause_team` 对齐。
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
