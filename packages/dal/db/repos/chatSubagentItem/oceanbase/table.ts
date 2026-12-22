import type { ColumnType, RawBuilder, Selectable } from 'kysely';

export const ChatSubagentItemTableName = 'chat_subagent_items';

export type ChatSubagentItemOceanBaseRow = {
  _id: string;
  team_id: string;
  sub_session_id: string;
  target_app_id: string;
  root_source_type: string;
  root_source_id: string;
  root_chat_id: ColumnType<
    Buffer | string,
    Buffer | RawBuilder<Buffer>,
    Buffer | RawBuilder<Buffer>
  >;
  root_chat_item_data_id: ColumnType<
    string,
    string | RawBuilder<string>,
    string | RawBuilder<string>
  >;
  run_seq: number;
  parent_run_seq: number | null;
  status: string | null;
  created_at: Date | null;
  input: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
  steps: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
};

export type ChatSubagentItemSelectableRow = Selectable<ChatSubagentItemOceanBaseRow>;

export type ChatSubagentItemDatabase = {
  chat_subagent_items: ChatSubagentItemOceanBaseRow;
};

/**
 * 子 Agent 单轮执行记录表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL（1-run-1-doc）。
 *
 * - `root_chat_id` 采用 `VARBINARY(4096)`（覆盖 1024 字符 × 4 字节 UTF-8 上界），
 *   消除 `PAD SPACE` 尾空格折叠与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；
 * - `root_chat_item_data_id` 采用 `MEDIUMTEXT NOT NULL`（与兄弟表 `chatitems.data_id`、`chat_item_responses.chat_item_data_id`、`chat_checkpoints.ai_chat_item_data_id` 对齐，兼容无界 `responseChatItemId`）；
 * - `status` 与 `created_at` 允许 `NULL` 以兼容历史读归一化（写契约仍严格必填/补默认）；
 * - 统一 `utf8mb4_bin` 区分大小写等值语义，托管索引以 `fg_` 命名（<= 63 ASCII 字节）。
 */
export const CHAT_SUBAGENT_ITEM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_subagent_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`sub_session_id\` VARCHAR(24) NOT NULL,
  \`target_app_id\` VARCHAR(24) NOT NULL,
  \`root_source_type\` VARCHAR(32) NOT NULL,
  \`root_source_id\` VARCHAR(24) NOT NULL,
  \`root_chat_id\` VARBINARY(4096) NOT NULL,
  \`root_chat_item_data_id\` MEDIUMTEXT NOT NULL,
  \`run_seq\` INT NOT NULL,
  \`parent_run_seq\` INT NULL,
  \`status\` VARCHAR(32) NULL,
  \`created_at\` DATETIME(3) NULL,
  \`input\` JSON NOT NULL,
  \`steps\` JSON NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sub_item_session_run\` (\`sub_session_id\`, \`run_seq\`),
  KEY \`fg_sub_item_root_chat\` (\`root_source_type\`, \`root_source_id\`, \`root_chat_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
