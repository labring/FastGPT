import type { Generated } from 'kysely';

export const TTSBufferTableName = 'buffer_tts';

export type TTSBufferOceanBaseRow = {
  _id: string;
  buffer_id: Buffer;
  text: string;
  text_hash: Generated<string>;
  buffer: Buffer;
  create_time: Date | null;
};

export type TTSBufferDatabase = {
  buffer_tts: TTSBufferOceanBaseRow;
};

/**
 * TTSBuffer 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `buffer_id` 使用 `VARBINARY(2048)` 承载精确字节等值语义，消除 `PAD SPACE` 尾空格碰撞与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；
 * - `text` 使用 `MEDIUMTEXT` 承载无界合成文本，并通过生成列 `text_hash`（SHA-256）承载组合索引前缀；
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const TTS_BUFFER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`buffer_tts\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`buffer_id\` VARBINARY(2048) NOT NULL,
  \`text\` MEDIUMTEXT NOT NULL,
  \`text_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`text\`, 256)) STORED,
  \`buffer\` LONGBLOB NOT NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_buffer_tts_key_create_time\` (\`buffer_id\`, \`text_hash\`, \`create_time\`, \`_id\`),
  KEY \`fg_buffer_tts_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
