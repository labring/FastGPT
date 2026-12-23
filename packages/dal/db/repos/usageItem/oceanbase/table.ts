export const UsageItemTableName = 'usage_items';

export type UsageItemOceanBaseRow = {
  _id: string;
  related_object_type: string | null;
  related_object_id: string | null;
  multiple_models: number | null;
  team_id: string | null;
  usage_id: string;
  name: string | null;
  amount: number | null;
  item_type: number | null;
  time: Date | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  chars_length: number | null;
  duration: number | null;
  pages: number | null;
  count: number | null;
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
  \`team_id\` VARCHAR(24) NULL,
  \`usage_id\` VARCHAR(24) NOT NULL,
  \`name\` MEDIUMTEXT NULL,
  \`amount\` DOUBLE NULL,
  \`item_type\` INT NULL,
  \`time\` DATETIME(3) NULL,
  \`input_tokens\` DOUBLE NULL,
  \`output_tokens\` DOUBLE NULL,
  \`total_tokens\` DOUBLE NULL,
  \`cache_read_tokens\` DOUBLE NULL,
  \`cache_creation_tokens\` DOUBLE NULL,
  \`chars_length\` DOUBLE NULL,
  \`duration\` DOUBLE NULL,
  \`pages\` DOUBLE NULL,
  \`count\` DOUBLE NULL,
  \`model_id\` MEDIUMTEXT NULL,
  \`model\` MEDIUMTEXT NULL,
  \`related_object_type\` VARCHAR(24) NULL,
  \`related_object_id\` MEDIUMTEXT NULL,
  \`multiple_models\` TINYINT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_usage_items_usage_id\` (\`usage_id\`, \`_id\`),
  KEY \`fg_usage_items_time_id\` (\`time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
