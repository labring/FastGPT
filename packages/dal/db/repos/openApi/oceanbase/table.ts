export const OpenApiTableName = 'openapis';
export const OpenApiKeyTagTableName = 'openapi_key_tags';

export type OpenApiOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  api_key: string;
  type: string | null;
  create_time: Date | null;
  last_used_time: Date | null;
  app_id: string | null;
  app_name: string | null;
  auth_proxy: number | null;
  disabled: number | null;
  name: string | null;
  usage_points: number | null;
  has_limit: number;
  limit_expired_time: Date | null;
  limit_max_usage_points: number | null;
};

export type OpenApiKeyTagOceanBaseRow = {
  key_id: string;
  tag_id: string;
  seq: number;
};

export type OpenApiDatabase = {
  openapis: OpenApiOceanBaseRow;
  openapi_key_tags: OpenApiKeyTagOceanBaseRow;
};

/**
 * OpenAPI Key 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 将原嵌套 `limit` 展平为 `has_limit` + `limit_expired_time` + `limit_max_usage_points` 标量列，
 *   精确区分 `limit: undefined` 与显式 `{ maxUsagePoints: -1 }`；
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const OPEN_API_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`openapis\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`api_key\` VARCHAR(255) NOT NULL,
  \`type\` VARCHAR(32) NULL DEFAULT 'personal',
  \`create_time\` DATETIME(3) NULL,
  \`last_used_time\` DATETIME(3) NULL,
  \`app_id\` VARCHAR(64) NULL,
  \`app_name\` VARCHAR(255) NULL,
  \`auth_proxy\` TINYINT(1) NULL DEFAULT 0,
  \`disabled\` TINYINT(1) NULL DEFAULT 0,
  \`name\` VARCHAR(255) NULL DEFAULT 'Api Key',
  \`usage_points\` DOUBLE NULL DEFAULT 0,
  \`has_limit\` TINYINT(1) NOT NULL DEFAULT 0,
  \`limit_expired_time\` DATETIME(3) NULL,
  \`limit_max_usage_points\` DOUBLE NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_oapi_team_id\` (\`team_id\`, \`_id\`),
  KEY \`fg_oapi_api_key\` (\`api_key\`),
  KEY \`fg_oapi_team_tmb_id\` (\`team_id\`, \`tmb_id\`, \`_id\`),
  KEY \`fg_oapi_team_type_app\` (\`team_id\`, \`type\`, \`app_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * OpenAPI Key 与个人标签 ER 关联子表 DDL（替代 MongoDB `tagIds` 数组 `$all`/`$unwind`/`$pull` 操作）。
 */
export const OPEN_API_KEY_TAG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`openapi_key_tags\` (
  \`key_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`key_id\`, \`tag_id\`),
  KEY \`fg_okt_key_seq\` (\`key_id\`, \`seq\`),
  KEY \`fg_okt_tag_key\` (\`tag_id\`, \`key_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
