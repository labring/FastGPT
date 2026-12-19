import type { ColumnType, Generated, Selectable } from 'kysely';

export const ChatTableName = 'chats';

export type ChatOceanBaseRow = {
  _id: string;
  chat_id: string;
  chat_id_byte_len: Generated<number>;
  team_id: string;
  tmb_id: string;
  source_type: string;
  app_id: string;
  app_version_id: string | null;
  create_time: Date | null;
  update_time: Date | null;
  title: string | null;
  custom_title: string | null;
  top: number | null;
  publish_source_type: string | null;
  publish_source_id: string | null;
  source: string;
  source_name: string | null;
  out_link_uid: string | null;
  variable_list: ColumnType<unknown, string | null, string | null>;
  welcome_text: string | null;
  variables: ColumnType<unknown, string | null, string | null>;
  plugin_inputs: ColumnType<unknown, string | null, string | null>;
  metadata: ColumnType<unknown, string | null, string | null>;
  has_good_feedback: number | null;
  has_bad_feedback: number | null;
  has_unread_good_feedback: number | null;
  has_unread_bad_feedback: number | null;
  error_count: number;
  summary_llm_input_tokens: number;
  summary_llm_output_tokens: number;
  cleanup_id: string | null;
  delete_time: Date | null;
  has_been_read: number | null;
};

export type ChatSelectableRow = Selectable<ChatOceanBaseRow>;

export type ChatDatabase = {
  chats: ChatOceanBaseRow;
};

/**
 * 会话主表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL（物理名保持 `chats`）。
 *
 * - 提取 `publish_source_type` / `publish_source_id`（`VARCHAR(128)` 兼容历史非 24-hex ID）与 `summary_llm_*_tokens` 原子累加列；
 * - 唯一索引 `fg_chats_src_app_chat_u` 包含生成列 `chat_id_byte_len`（全部 `NOT NULL`），在 `utf8mb4_bin` `PAD SPACE` 下严格区分尾空格并杜绝 SQL `NULL != NULL` 漏洞；
 * - `out_link_uid` 扩展至 `VARCHAR(1024)` 对齐 `customUid` 公开上限；
 * - `has_been_read` 允许 `NULL` 且无默认值，精确区分历史缺失（`undefined`）与新建显式 `false`（`0`）；
 * - `title` / `custom_title` / `source_name` / `welcome_text` 采用 `MEDIUMTEXT` 防止无上限文本 64KB 截断；
 * - 历史物理列名 `app_id` 对应领域契约 `sourceId`；统一 `utf8mb4_bin` 与 `fg_` 索引命名。
 */
export const CHAT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chats\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARCHAR(1024) NOT NULL,
  \`chat_id_byte_len\` INT GENERATED ALWAYS AS (OCTET_LENGTH(\`chat_id\`)) STORED NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`source_type\` VARCHAR(32) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`app_version_id\` VARCHAR(24) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`title\` MEDIUMTEXT NULL,
  \`custom_title\` MEDIUMTEXT NULL,
  \`top\` TINYINT(1) NULL DEFAULT 0,
  \`publish_source_type\` VARCHAR(64) NULL,
  \`publish_source_id\` VARCHAR(128) NULL,
  \`source\` VARCHAR(64) NOT NULL,
  \`source_name\` MEDIUMTEXT NULL,
  \`out_link_uid\` VARCHAR(1024) NULL,
  \`variable_list\` JSON NULL,
  \`welcome_text\` MEDIUMTEXT NULL,
  \`variables\` JSON NULL,
  \`plugin_inputs\` JSON NULL,
  \`metadata\` JSON NULL,
  \`has_good_feedback\` TINYINT(1) NULL,
  \`has_bad_feedback\` TINYINT(1) NULL,
  \`has_unread_good_feedback\` TINYINT(1) NULL,
  \`has_unread_bad_feedback\` TINYINT(1) NULL,
  \`error_count\` INT NOT NULL DEFAULT 0,
  \`summary_llm_input_tokens\` DOUBLE NOT NULL DEFAULT 0,
  \`summary_llm_output_tokens\` DOUBLE NOT NULL DEFAULT 0,
  \`cleanup_id\` VARCHAR(24) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`has_been_read\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_chats_src_app_chat_u\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`chat_id_byte_len\`),
  KEY \`fg_chats_pending_cleanup\` (\`cleanup_id\`, \`delete_time\`),
  KEY \`fg_chats_src_cleanup\` (\`source_type\`, \`app_id\`, \`cleanup_id\`),
  KEY \`fg_chats_utime_team\` (\`update_time\`, \`team_id\`),
  KEY \`fg_chats_retention_cursor\` (\`team_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_chats_tmb_app_del_top_utime\` (\`tmb_id\`, \`app_id\`, \`delete_time\`, \`top\`, \`update_time\`),
  KEY \`fg_chats_pub_outlink_utime\` (\`publish_source_type\`, \`publish_source_id\`, \`out_link_uid\`, \`update_time\`),
  KEY \`fg_chats_app_utime_id\` (\`app_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_chats_app_tmb_utime\` (\`app_id\`, \`tmb_id\`, \`update_time\`),
  KEY \`fg_chats_app_outlink_tmb\` (\`app_id\`, \`out_link_uid\`, \`tmb_id\`),
  KEY \`fg_chats_app_good_fb\` (\`app_id\`, \`has_good_feedback\`, \`update_time\`),
  KEY \`fg_chats_app_bad_fb\` (\`app_id\`, \`has_bad_feedback\`, \`update_time\`),
  KEY \`fg_chats_app_unread_good\` (\`app_id\`, \`has_unread_good_feedback\`, \`update_time\`),
  KEY \`fg_chats_app_unread_bad\` (\`app_id\`, \`has_unread_bad_feedback\`, \`update_time\`),
  KEY \`fg_chats_app_err_utime\` (\`app_id\`, \`error_count\`, \`update_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
