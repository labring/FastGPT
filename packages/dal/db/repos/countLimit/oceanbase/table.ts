import type { GeneratedAlways } from 'kysely';

export const CountLimitTableName = 'system_count_limits';

export type CountLimitOceanBaseRow = {
  _id: string;
  type: Buffer;
  type_hash: GeneratedAlways<string>;
  key: Buffer;
  key_hash: GeneratedAlways<string>;
  count: number | null;
  create_time: Date | null;
};

export type CountLimitDatabase = {
  system_count_limits: CountLimitOceanBaseRow;
};

/**
 * CountLimit 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `count` 使用 `DOUBLE` 保持与 `z.number().finite()` 的小数/大整数 1:1 契约兼容；
 * - `type` 与 `key` 使用 `MEDIUMBLOB` 承载无界原始 UTF-8 字节（与 `repo.type.ts` 无长度上限的非空白字符串契约一致），
 *   消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞、`NO_BACKSLASH_ESCAPES` 反斜杠翻倍及字节截断；
 * - 生成列 `type_hash` / `key_hash`（SHA-256 HEX）承载唯一约束与二级索引定位，读写删始终叠加原始 `MEDIUMBLOB` 字节等值复验以防理论哈希碰撞；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名。
 */
export const COUNT_LIMIT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_count_limits\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type\` MEDIUMBLOB NOT NULL,
  \`type_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`type\`, 256)) STORED NOT NULL,
  \`key\` MEDIUMBLOB NOT NULL,
  \`key_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`key\`, 256)) STORED NOT NULL,
  \`count\` DOUBLE NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_count_limits_type_key\` (\`type_hash\`, \`key_hash\`),
  KEY \`fg_count_limits_key\` (\`key_hash\`, \`_id\`),
  KEY \`fg_count_limits_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
