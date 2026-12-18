export const UsageItemTableName = 'usage_items';

export type UsageItemOceanBaseRow = {
  _id: string;
  team_id: string;
  usage_id: string;
  name: string | null;
  amount: number | null;
  item_type: number | null;
  time: Date | null;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  total_tokens: string | number | null;
  cache_read_tokens: string | number | null;
  cache_creation_tokens: string | number | null;
  chars_length: string | number | null;
  duration: number | null;
  pages: string | number | null;
  count: string | number | null;
  model_id: string | null;
  model: string | null;
};

export type UsageItemDatabase = {
  usage_items: UsageItemOceanBaseRow;
};

/**
 * UsageItem 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 将 Mongo 历史 `usageId: hashed` 索引转换为标准 B-tree 复合索引 `(usage_id, _id)`，
 * 保留 `utf8mb4_bin` 区分大小写排序与非 ID 模型名精确匹配，托管索引以 `fg_` 命名。
 */
export const USAGE_ITEM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`usage_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`usage_id\` VARCHAR(24) NOT NULL,
  \`name\` TEXT NULL,
  \`amount\` DOUBLE NULL,
  \`item_type\` INT NULL,
  \`time\` DATETIME(3) NULL,
  \`input_tokens\` BIGINT NULL,
  \`output_tokens\` BIGINT NULL,
  \`total_tokens\` BIGINT NULL,
  \`cache_read_tokens\` BIGINT NULL,
  \`cache_creation_tokens\` BIGINT NULL,
  \`chars_length\` BIGINT NULL,
  \`duration\` DOUBLE NULL,
  \`pages\` BIGINT NULL,
  \`count\` BIGINT NULL,
  \`model_id\` VARCHAR(255) NULL,
  \`model\` VARCHAR(255) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_usage_items_usage_id\` (\`usage_id\`, \`_id\`),
  KEY \`fg_usage_items_time_id\` (\`time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
