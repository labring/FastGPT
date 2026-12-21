import type { ColumnType } from 'kysely';

export const AppChatLogTableName = 'app_chat_logs';
export const AppChatLogActiveChatUniqueKeyName = 'fg_acl_active_chat_uq';

export type AppChatLogRow = {
  _id: string;
  team_id: string;
  app_id: string;
  chat_id: string;
  user_id: string;
  active_chat_key: ColumnType<string | null, string | null | undefined, string | null>;
  publish_source_type: string | null;
  publish_source_id: string | null;
  source: string;
  source_name: string | null;
  create_time: Date;
  update_time: Date;
  chat_item_count: number | null;
  error_count: number | null;
  total_points: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  good_feedback_count: number | null;
  bad_feedback_count: number | null;
  total_response_time: number | null;
  is_first_chat: number | null;
};

export type AppChatLogsDatabase = {
  app_chat_logs: AppChatLogRow;
};

/**
 * `app_chat_logs` 表 OceanBase DDL（数据源 `log`）：
 * - 显式提取 `publish_source_type` 与 `publish_source_id` 支撑渠道归因聚合与过滤；
 * - `chat_id` 保留 `VARCHAR(1024)`、`user_id` 使用 `MEDIUMTEXT NOT NULL` 配合 `user_id(191)` 前缀索引，
 *   `source_name` 使用 `MEDIUMTEXT NULL`（写入契约与发布渠道名称无长度上限），
 *   兼容任意长度外链用户身份与渠道名称（>255 字符）并保持索引键长上限；
 * - 通过可空 `active_chat_key` + `fg_acl_active_chat_uq` 为 `(team_id, app_id, chat_id)` 15 分钟滑动窗口首写提供互斥点；
 * - 指标列使用可空 `DOUBLE` 兼顾浮点积分/耗时及历史空值行读取契约。
 */
export const APP_CHAT_LOG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_chat_logs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARCHAR(1024) NOT NULL,
  \`user_id\` MEDIUMTEXT NOT NULL,
  \`active_chat_key\` VARCHAR(64) NULL,
  \`publish_source_type\` VARCHAR(64) NULL,
  \`publish_source_id\` VARCHAR(24) NULL,
  \`source\` VARCHAR(64) NOT NULL,
  \`source_name\` MEDIUMTEXT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  \`chat_item_count\` DOUBLE NULL DEFAULT 0,
  \`error_count\` DOUBLE NULL DEFAULT 0,
  \`total_points\` DOUBLE NULL DEFAULT 0,
  \`total_input_tokens\` DOUBLE NULL DEFAULT 0,
  \`total_output_tokens\` DOUBLE NULL DEFAULT 0,
  \`good_feedback_count\` DOUBLE NULL DEFAULT 0,
  \`bad_feedback_count\` DOUBLE NULL DEFAULT 0,
  \`total_response_time\` DOUBLE NULL DEFAULT 0,
  \`is_first_chat\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_acl_active_chat_uq\` (\`active_chat_key\`),
  KEY \`fg_acl_team_app_ut_usr\` (\`team_id\`, \`app_id\`, \`update_time\`, \`user_id\`(191)),
  KEY \`fg_acl_first_ct\` (\`is_first_chat\`, \`team_id\`, \`app_id\`, \`source\`, \`create_time\`),
  KEY \`fg_acl_usr_ct\` (\`team_id\`, \`app_id\`, \`user_id\`(191), \`create_time\`),
  KEY \`fg_acl_chat_ut\` (\`team_id\`, \`app_id\`, \`chat_id\`(191), \`update_time\`, \`_id\`),
  KEY \`fg_acl_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
