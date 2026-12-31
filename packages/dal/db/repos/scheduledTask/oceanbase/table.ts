import type { ColumnType } from 'kysely';

export const ScheduledTaskTableName = 'app_scheduled_tasks';

export type ScheduledTaskOceanBaseRow = {
  _id: string;
  app_id: string;
  team_id: string;
  client_id: string | null;
  name: string;
  enabled: number;
  rule_json: ColumnType<unknown, string | null, string | null>;
  version_id: string;
  is_published: number;
  global_variables_json: ColumnType<unknown, string | null, string | null>;
  preset_text: string;
  files_json: ColumnType<unknown, string | null, string | null>;
  next_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type ScheduledTaskDatabase = {
  app_scheduled_tasks: ScheduledTaskOceanBaseRow;
};

/** 定时任务表 OceanBase（MySQL 兼容模式）原生建表 DDL。 */
export const SCHEDULED_TASK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_scheduled_tasks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`client_id\` VARCHAR(64) NULL,
  \`name\` VARCHAR(100) NOT NULL,
  \`enabled\` TINYINT(1) NOT NULL DEFAULT 0,
  \`rule_json\` JSON NOT NULL,
  \`version_id\` VARCHAR(24) NOT NULL,
  \`is_published\` TINYINT(1) NOT NULL DEFAULT 0,
  \`global_variables_json\` JSON NOT NULL,
  \`preset_text\` MEDIUMTEXT NOT NULL,
  \`files_json\` JSON NOT NULL,
  \`next_run_at\` DATETIME(3) NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`updated_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sched_task_app\` (\`app_id\`, \`created_at\`, \`_id\`),
  KEY \`fg_sched_task_app_version\` (\`app_id\`, \`version_id\`),
  KEY \`fg_sched_task_published_due\` (\`is_published\`, \`enabled\`, \`next_run_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
