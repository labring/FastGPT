import type { GeneratedAlways } from 'kysely';

export const AIModelCatalogTableName = 'ai_default_models';

export type AIModelCatalogOceanBaseRow = {
  _id: string;
  scope: string;
  team_id: string | null;
  scope_key: GeneratedAlways<string | null>;
  default_model_ids: unknown;
  catalog_revision: number | null;
  pending_issue_scans: unknown;
  has_pending_scans: GeneratedAlways<number | null>;
};

export type AIModelCatalogDatabase = {
  ai_default_models: AIModelCatalogOceanBaseRow;
};

/**
 * AIModelCatalog（`ai_default_models`）表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 通过虚拟生成列 `scope_key`（`'system'` / `'team:<team_id>'`，缺失 `team_id` 的 team 行归 `NULL`）
 *   等价映射 MongoDB 两条部分唯一索引（规避 SQL `UNIQUE KEY` 对 `NULL != NULL` 的语义差异）；
 * - 通过虚拟生成列 `has_pending_scans` 与索引 `fg_ai_model_cat_pending` 支撑待扫描队列游标迭代；
 * - 显式声明 `utf8mb4_bin` 区分大小写。
 */
export const AI_MODEL_CATALOG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ai_default_models\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`scope\` VARCHAR(32) NOT NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`scope_key\` VARCHAR(40) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'system' THEN 'system' WHEN \`scope\` = 'team' AND \`team_id\` IS NOT NULL THEN CONCAT('team:', \`team_id\`) ELSE NULL END) VIRTUAL,
  \`default_model_ids\` JSON NULL,
  \`catalog_revision\` DOUBLE NULL,
  \`pending_issue_scans\` JSON NULL,
  \`has_pending_scans\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`pending_issue_scans\` IS NOT NULL THEN 1 ELSE NULL END) VIRTUAL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ai_model_cat_scope_key\` (\`scope_key\`),
  KEY \`fg_ai_model_cat_pending\` (\`has_pending_scans\`, \`_id\`, \`scope\`, \`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
