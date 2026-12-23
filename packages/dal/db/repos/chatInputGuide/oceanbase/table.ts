import type { GeneratedAlways } from 'kysely';

export const ChatInputGuideTableName = 'chat_input_guides';

export type ChatInputGuideOceanBaseRow = {
  _id: string;
  app_id: string;
  text: string | null;
  text_sha256: GeneratedAlways<string>;
};

export type ChatInputGuideDatabase = {
  chat_input_guides: ChatInputGuideOceanBaseRow;
};

/**
 * ChatInputGuide 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * `text` 长度不受限（MEDIUMTEXT），通过持久化生成列 `text_sha256` 映射固定长度唯一索引，
 * 既兼容超长引导词（>768 字符），又保证 `(app_id, text)` 全长区分大小写严格唯一。
 */
export const CHAT_INPUT_GUIDE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`chat_input_guides\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`text\` MEDIUMTEXT NULL,
  \`text_sha256\` CHAR(64) GENERATED ALWAYS AS (COALESCE(SHA2(\`text\`, 256), RPAD('NULL', 64, '_'))) STORED NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_input_guide_app_text_sha\` (\`app_id\`, \`text_sha256\`),
  KEY \`fg_chat_input_guide_app_id\` (\`app_id\`, \`_id\` DESC)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
