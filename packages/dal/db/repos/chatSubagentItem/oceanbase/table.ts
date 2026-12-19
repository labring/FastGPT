import type { ColumnType, Selectable } from 'kysely';

export const ChatSubagentItemTableName = 'chat_subagent_items';

export type ChatSubagentItemOceanBaseRow = {
  _id: string;
  team_id: string;
  sub_session_id: string;
  target_app_id: string;
  root_source_type: string;
  root_source_id: string;
  root_chat_id: string;
  root_chat_item_data_id: string;
  run_seq: number;
  parent_run_seq: number | null;
  status: string | null;
  created_at: Date | null;
  input: ColumnType<unknown, string, string>;
  steps: ColumnType<unknown, string, string>;
};

export type ChatSubagentItemSelectableRow = Selectable<ChatSubagentItemOceanBaseRow>;

export type ChatSubagentItemDatabase = {
  chat_subagent_items: ChatSubagentItemOceanBaseRow;
};

/**
 * 子 Agent 单轮执行记录表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL（1-run-1-doc）。
 *
 * - `root_chat_id` 与 `root_chat_item_data_id` 对齐 `ChatIdSchema` / `CreateChatSubagentRunWriteSchema`（1024 字符）；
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
  \`root_chat_id\` VARCHAR(1024) NOT NULL,
  \`root_chat_item_data_id\` VARCHAR(1024) NOT NULL,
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
