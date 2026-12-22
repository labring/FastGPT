import type { ColumnType } from 'kysely';

export const TeamAuditTableName = 'operationlogs';

export type TeamAuditRow = {
  _id: string;
  team_id: string;
  tmb_id: string | null;
  scope: string | null;
  timestamp: Date;
  event: string;
  resources: ColumnType<unknown, string | null, string | null>;
  metadata: ColumnType<unknown, string | null, string | null>;
};

export type TeamAuditsDatabase = {
  operationlogs: TeamAuditRow;
};

/**
 * `operationlogs`（TeamAudit 领域）表 OceanBase DDL（数据源 `log`）：
 * - 物理表名保持与存量 Mongo 集合 `operationlogs` 一致；
 * - 对齐按团队时间窗分页、管理员审计分页与跨团队过期冷归档查询所需全部复合索引。
 */
export const TEAM_AUDIT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`operationlogs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`scope\` VARCHAR(32) NULL,
  \`timestamp\` DATETIME(3) NOT NULL,
  \`event\` VARCHAR(128) NOT NULL,
  \`resources\` JSON NULL,
  \`metadata\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_op_log_team_ts_id\` (\`team_id\`, \`timestamp\`, \`_id\`, \`tmb_id\`, \`event\`),
  KEY \`fg_op_log_team_tmb_evt\` (\`team_id\`, \`tmb_id\`, \`event\`),
  KEY \`fg_op_log_evt_id\` (\`event\`, \`_id\`),
  KEY \`fg_op_log_evt_ts_id\` (\`event\`, \`timestamp\`, \`_id\`),
  KEY \`fg_op_log_ts_team\` (\`timestamp\`, \`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
