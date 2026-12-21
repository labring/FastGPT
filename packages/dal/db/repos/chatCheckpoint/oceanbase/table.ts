import type { ColumnType, RawBuilder, Selectable } from 'kysely';

export const ChatCheckpointTableName = 'chat_checkpoints';

export type ChatCheckpointOceanBaseRow = {
  _id: string;
  team_id: string;
  source_type: string;
  source_id: string;
  chat_id: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  ai_chat_item_data_id: ColumnType<
    string,
    string | RawBuilder<string>,
    string | RawBuilder<string>
  >;
  usage_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  scopes: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
  pending_interrupts: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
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
 * - 精确键 `chat_id` 采用 `VARBINARY(4096)`（覆盖 `ChatIdSchema` 1024 字符 × 4 字节 UTF-8 上界），
 *   唯一索引 `fg_chat_ckpt_chat_u` 直接消除 `utf8mb4_bin` `PAD SPACE` 尾空格冲突与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；
 * - `ai_chat_item_data_id` 采用 `MEDIUMTEXT` 以完整容纳无上限 `responseChatItemId` 及取消归档前后缀拼接 ID；
 * - 统一 `utf8mb4_bin` 区分大小写等值语义，托管索引以 `fg_` 命名（<= 63 ASCII 字节）。
 */
export const CHAT_CHECKPOINT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_checkpoints\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`source_type\` VARCHAR(32) NOT NULL,
  \`source_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARBINARY(4096) NOT NULL,
  \`ai_chat_item_data_id\` MEDIUMTEXT NOT NULL,
  \`usage_id\` VARCHAR(64) NULL,
  \`scopes\` JSON NOT NULL,
  \`pending_interrupts\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`updated_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_chat_ckpt_chat_u\` (\`source_type\`, \`source_id\`, \`chat_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
