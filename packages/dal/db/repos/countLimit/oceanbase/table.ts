export const CountLimitTableName = 'system_count_limits';

export type CountLimitOceanBaseRow = {
  _id: string;
  type: Buffer;
  key: Buffer;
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
 * - `type` 与 `key` 使用 `VARBINARY` 承载精确字节语义，消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞、反斜杠翻倍及排序偏差；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名。
 */
export const COUNT_LIMIT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_count_limits\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type\` VARBINARY(512) NOT NULL,
  \`key\` VARBINARY(1536) NOT NULL,
  \`count\` DOUBLE NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_count_limits_type_key\` (\`type\`, \`key\`),
  KEY \`fg_count_limits_key\` (\`key\`, \`type\`, \`_id\`),
  KEY \`fg_count_limits_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
