import type { ColumnType, Generated, RawBuilder, Selectable } from 'kysely';

export const ChatItemTableName = 'chatitems';

export type ChatItemOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  user_id: string | null;
  source_type: string;
  app_id: string;
  chat_id: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  data_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  data_id_hash: Generated<string>;
  time: Date | null;
  hide_in_ui: number | null;
  obj: string;
  value: ColumnType<unknown, RawBuilder<string>, RawBuilder<string>>;
  memories: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  error_msg: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  duration_seconds: number | null;
  cite_collection_ids: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  user_good_feedback: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  user_good_feedback_is_null: number;
  user_bad_feedback: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  user_bad_feedback_is_null: number;
  custom_feedbacks: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  admin_feedback: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  is_feedback_read: number | null;
  delete_time: Date | null;
  version: number | null;
  has_context_checkpoint: number;
  has_plan: number;
  has_workflow_builder_version: number;
  response_data: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
};

export type ChatItemSelectableRow = Selectable<ChatItemOceanBaseRow>;

export type ChatItemDatabase = {
  chatitems: ChatItemOceanBaseRow;
};

/**
 * 聊天消息明细表 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL（物理名保持历史原位 `chatitems`）。
 *
 * - 提取 `has_context_checkpoint` / `has_plan` / `has_workflow_builder_version` 派生索引列，替代 Mongo `$elemMatch`；
 * - 显式携带 `user_*_feedback_is_null` 哨兵列以无损保留 `undefined` / `null` / `string` 三态反馈语义；
 * - `chat_id` 采用 `VARBINARY(4096)` 消除 `PAD SPACE` 尾空格折叠与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；
 * - `data_id` 采用 `MEDIUMTEXT` + 生成列 `data_id_hash`（SHA-256），兼容无上限 `responseChatItemId` 及取消归档前后缀拼接 ID 并维持复合索引命中；
 * - `error_msg` / `user_good_feedback` / `user_bad_feedback` 使用 `MEDIUMTEXT`（规避 `TEXT` 64KB 截断）；
 * - `version INT NULL` 对齐 Mongoose `__v` 乐观并发锁（历史缺失记录为 `NULL`，新建为 `0`）；
 * - 历史物理列名 `app_id` 对应领域契约 `sourceId`；统一 `utf8mb4_bin` 与 `fg_` 索引命名。
 */
export const CHAT_ITEM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chatitems\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NULL,
  \`source_type\` VARCHAR(32) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARBINARY(4096) NOT NULL,
  \`data_id\` MEDIUMTEXT NOT NULL,
  \`data_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`data_id\`, 256)) STORED NOT NULL,
  \`time\` DATETIME(3) NULL,
  \`hide_in_ui\` TINYINT(1) NULL DEFAULT 0,
  \`obj\` VARCHAR(32) NOT NULL,
  \`value\` JSON NOT NULL,
  \`memories\` JSON NULL,
  \`error_msg\` MEDIUMTEXT NULL,
  \`duration_seconds\` DOUBLE NULL,
  \`cite_collection_ids\` JSON NULL,
  \`user_good_feedback\` MEDIUMTEXT NULL,
  \`user_good_feedback_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`user_bad_feedback\` MEDIUMTEXT NULL,
  \`user_bad_feedback_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`custom_feedbacks\` JSON NULL,
  \`admin_feedback\` JSON NULL,
  \`is_feedback_read\` TINYINT(1) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`version\` INT NULL,
  \`has_context_checkpoint\` TINYINT(1) NOT NULL DEFAULT 0,
  \`has_plan\` TINYINT(1) NOT NULL DEFAULT 0,
  \`has_workflow_builder_version\` TINYINT(1) NOT NULL DEFAULT 0,
  \`response_data\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ci_src_chat_data\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`data_id_hash\`, \`_id\`),
  KEY \`fg_ci_src_chat_del_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_chatitem_src_app_chat_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`_id\`),
  KEY \`fg_ci_src_chat_obj_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`obj\`, \`_id\`),
  KEY \`fg_ci_src_chat_ckpt_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`obj\`, \`has_context_checkpoint\`, \`_id\`),
  KEY \`fg_ci_src_chat_plan_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`obj\`, \`has_plan\`, \`_id\`),
  KEY \`fg_ci_src_chat_wbv_id\` (\`source_type\`, \`app_id\`, \`chat_id\`, \`obj\`, \`has_workflow_builder_version\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
