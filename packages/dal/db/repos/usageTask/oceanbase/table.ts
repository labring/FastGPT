export const UsageTaskTableName = 'usage_tasks';

export type UsageTaskOceanBaseRow = {
  _id: string;
  team_id: string;
  created_at: Date;
  payload_hash: string;
  status: 'pending' | 'blocked' | 'settled';
  payload_json: unknown;
  usage_id: string | null;
  settled_at: Date | null;
  expires_at: Date | null;
  blocked_at: Date | null;
  reason: string | null;
};

export type UsageTaskDatabase = {
  usage_tasks: UsageTaskOceanBaseRow;
};

/**
 * UsageTask 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 使用 `utf8mb4_bin` 排序并配置团队待处理任务时序索引、待处理团队聚合索引及 TTL 过期索引（前缀 `fg_`）。
 */
export const USAGE_TASK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`usage_tasks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(64) NOT NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`payload_hash\` VARCHAR(128) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`payload_json\` JSON NULL,
  \`usage_id\` VARCHAR(64) NULL,
  \`settled_at\` DATETIME(3) NULL,
  \`expires_at\` DATETIME(3) NULL,
  \`blocked_at\` DATETIME(3) NULL,
  \`reason\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_usage_task_team_status_ctime\` (\`team_id\`, \`status\`, \`created_at\`, \`_id\`),
  KEY \`fg_usage_task_status_team\` (\`status\`, \`team_id\`),
  KEY \`fg_usage_task_expiry\` (\`expires_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
