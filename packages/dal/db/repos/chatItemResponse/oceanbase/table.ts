import type { ColumnType, Generated, RawBuilder, Selectable } from 'kysely';

export const ChatItemResponseTableName = 'chat_item_responses';

export type ChatItemResponseOceanBaseRow = {
  _id: string;
  team_id: string;
  source_type: string;
  app_id: string;
  chat_id: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  chat_item_data_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  chat_item_data_id_hash: Generated<string>;
  total_points: number;
  data: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
  time: Date;
};

export type ChatItemResponseSelectableRow = Selectable<ChatItemResponseOceanBaseRow>;

export type ChatItemResponseDatabase = {
  chat_item_responses: ChatItemResponseOceanBaseRow;
};

/**
 * 节点响应明细表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - `chat_id` 采用 `VARBINARY(4096)` 消除 `PAD SPACE` 尾空格折叠与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；
 * - `chat_item_data_id` 采用 `MEDIUMTEXT` + 生成列 `chat_item_data_id_hash`（SHA-256），兼容无上限 `responseChatItemId` 并维持复合索引命中；
 * - Signal 4：预提取有限数值 `total_points DOUBLE NOT NULL DEFAULT 0` 支持数据库侧 `SUM(total_points)` 聚合；
 * - 历史物理列名 `app_id` 对应领域契约 `sourceId`；
 * - 统一 `utf8mb4_bin` 区分大小写等值语义，托管索引以 `fg_` 命名（<= 63 ASCII 字节）。
 */
export const CHAT_ITEM_RESPONSE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_item_responses\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`source_type\` VARCHAR(32) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARBINARY(4096) NOT NULL,
  \`chat_item_data_id\` MEDIUMTEXT NOT NULL,
  \`chat_item_data_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`chat_item_data_id\`, 256)) STORED NOT NULL,
  \`total_points\` DOUBLE NOT NULL DEFAULT 0,
  \`data\` JSON NOT NULL,
  \`time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cir_src_chat_data_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`chat_item_data_id_hash\`, \`_id\`),
  KEY \`fg_cir_team_time\` (\`team_id\`, \`time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
