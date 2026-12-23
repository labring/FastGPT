import type { ColumnType } from 'kysely';

export const AppLogKeysTableName = 'app_log_keys';

export type AppLogKeysOceanBaseRow = {
  _id: string;
  team_id: string;
  app_id: string;
  log_keys: ColumnType<unknown, string | null, string | null>;
};

export type AppLogKeysDatabase = {
  app_log_keys: AppLogKeysOceanBaseRow;
};

/**
 * AppLogKeys 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 为 `(team_id, app_id)` 补齐复合唯一键 `fg_app_log_keys_team_app`，保障原子 upsert 语义。
 */
export const APP_LOG_KEYS_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_log_keys\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`log_keys\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_app_log_keys_team_app\` (\`team_id\`, \`app_id\`),
  KEY \`fg_app_log_keys_app_id\` (\`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
