import type { ColumnType } from 'kysely';

export const ModerationRecordTableName = 'system_moderation_records' as const;

export type ModerationRecordOceanBaseRow = {
  _id: string;
  team_id: string | null;
  app_id: string | null;
  stage: string;
  verdict: string;
  action_taken: string;
  create_time: Date;
  detail: ColumnType<unknown, string, string>;
};

export type ModerationRecordDatabase = {
  system_moderation_records: ModerationRecordOceanBaseRow;
};

/**
 * ModerationRecord 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 抽离列表筛选与排序高频标量列（`team_id`、`app_id`、`stage`、`verdict`、`action_taken`、`create_time`）
 * 并按与 MongoDB 对称的 `(create_time, _id)` 复合键建立 `fg_` 托管索引；明细与可选上下文字段置于
 * `detail JSON NOT NULL`，显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义。
 */
export const MODERATION_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_moderation_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`app_id\` VARCHAR(128) NULL,
  \`stage\` VARCHAR(64) NOT NULL,
  \`verdict\` VARCHAR(64) NOT NULL,
  \`action_taken\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`detail\` JSON NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_mod_rec_ctime_id\` (\`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_team_ctime_id\` (\`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_verdict_ctime_id\` (\`verdict\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_stage_ctime_id\` (\`stage\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_app_ctime_id\` (\`app_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_action_ctime_id\` (\`action_taken\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
