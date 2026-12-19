import type { ColumnType, Generated, Selectable } from 'kysely';

export const ChatCheckpointTableName = 'chat_checkpoints';

export type ChatCheckpointOceanBaseRow = {
  _id: string;
  team_id: string;
  source_type: string;
  source_id: string;
  chat_id: string;
  chat_id_byte_len: Generated<number>;
  ai_chat_item_data_id: string;
  usage_id: string | null;
  scopes: ColumnType<unknown, string, string>;
  pending_interrupts: ColumnType<unknown, string, string>;
  created_at: Date;
  updated_at: Date;
};

export type ChatCheckpointSelectableRow = Selectable<ChatCheckpointOceanBaseRow>;

export type ChatCheckpointDatabase = {
  chat_checkpoints: ChatCheckpointOceanBaseRow;
};

/**
 * 会话活跃挂起断点表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - 表中仅存当前未完成的活跃挂起断点（存在即活跃，完成/停止/回滚/删会话即物理删除）；
 * - 唯一索引 `fg_chat_ckpt_chat_u` 包含生成列 `chat_id_byte_len`（全部 `NOT NULL`），在 `utf8mb4_bin` `PAD SPACE` 下严格区分尾空格并杜绝 SQL `NULL != NULL` 漏洞；
 * - `ai_chat_item_data_id` 采用 `MEDIUMTEXT` 以完整容纳无上限 `responseChatItemId` 及取消归档前后缀拼接 ID；
 * - 统一 `utf8mb4_bin` 区分大小写等值语义，托管索引以 `fg_` 命名（<= 63 ASCII 字节）。
 */
export const CHAT_CHECKPOINT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_checkpoints\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`source_type\` VARCHAR(32) NOT NULL,
  \`source_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARCHAR(1024) NOT NULL,
  \`chat_id_byte_len\` INT GENERATED ALWAYS AS (OCTET_LENGTH(\`chat_id\`)) STORED NOT NULL,
  \`ai_chat_item_data_id\` MEDIUMTEXT NOT NULL,
  \`usage_id\` VARCHAR(64) NULL,
  \`scopes\` JSON NOT NULL,
  \`pending_interrupts\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`updated_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_chat_ckpt_chat_u\` (\`source_type\`, \`source_id\`, \`chat_id\`, \`chat_id_byte_len\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
