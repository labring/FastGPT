import type { Generated } from 'kysely';

export const OpenApiTagTableName = 'openapi_tags';

export type OpenApiTagOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  name: string;
  normalized_name: string;
  type: string;
  order: number | null;
  sort_order: Generated<number>;
  create_time: Date | null;
  update_time: Date | null;
};

export type OpenApiTagSelectableRow = Omit<OpenApiTagOceanBaseRow, 'sort_order'>;

export type OpenApiTagDatabase = {
  openapi_tags: OpenApiTagOceanBaseRow;
};

/**
 * OpenApiTag 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 使用生成列 `sort_order = COALESCE(order, 100)` 与复合索引 `fg_oat_member_order`，
 *   保持 `NULL`/缺省排序权重按 `DEFAULT_OPEN_API_TAG_ORDER(100)` 归并的序语义，与 Mongo `$ifNull` 对齐；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const OPEN_API_TAG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`openapi_tags\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(255) NOT NULL,
  \`normalized_name\` VARCHAR(255) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`order\` DOUBLE NULL DEFAULT 100,
  \`sort_order\` DOUBLE GENERATED ALWAYS AS (COALESCE(\`order\`, 100)) STORED,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_oat_member_norm\` (\`team_id\`, \`tmb_id\`, \`normalized_name\`),
  KEY \`fg_oat_member_order\` (\`team_id\`, \`tmb_id\`, \`sort_order\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
