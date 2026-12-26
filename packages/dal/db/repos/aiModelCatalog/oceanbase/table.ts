import type { GeneratedAlways } from 'kysely';

export const AIModelCatalogTableName = 'ai_default_models';
export const AIModelCatalogPendingScanTableName = 'ai_default_model_pending_scans';

export type AIModelCatalogOceanBaseRow = {
  _id: string;
  scope: string;
  team_id: string | null;
  scope_key: GeneratedAlways<string | null>;
  default_model_ids: unknown;
  catalog_revision: number | null;
};

export type AIModelCatalogPendingScanOceanBaseRow = {
  catalog_id: string;
  revision: number;
  changes: unknown;
  created_at_ms: number | null;
  due_at_ms: number | null;
};

export type AIModelCatalogDatabase = {
  ai_default_models: AIModelCatalogOceanBaseRow;
  ai_default_model_pending_scans: AIModelCatalogPendingScanOceanBaseRow;
};

/**
 * AIModelCatalog（`ai_default_models`）表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 通过持久化生成列（STORED）`scope_key`（`'system'` / `'team:<team_id>'`，缺失 `team_id` 的 team 行归 `NULL`）
 *   等价映射 MongoDB 两条部分唯一索引（规避 SQL `UNIQUE KEY` 对 `NULL != NULL` 的语义差异）；
 * - 待办扫描批次按四信号拆表至 `ai_default_model_pending_scans`，避免单行 JSON 数组无上限膨胀与整列重写；
 * - 显式声明 `utf8mb4_bin` 区分大小写。
 */
export const AI_MODEL_CATALOG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ai_default_models\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`scope\` VARCHAR(32) NOT NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`scope_key\` VARCHAR(40) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'system' THEN 'system' WHEN \`scope\` = 'team' AND \`team_id\` IS NOT NULL THEN CONCAT('team:', \`team_id\`) ELSE NULL END) STORED,
  \`default_model_ids\` JSON NULL,
  \`catalog_revision\` DOUBLE NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ai_model_cat_scope_key\` (\`scope_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * AIModelCatalog 待扫描批次子表 DDL（按目录与修订号逐批追加/确认，保留每批 `changes` 原生 JSON 与修订号顺序）。
 */
export const AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ai_default_model_pending_scans\` (
  \`catalog_id\` VARCHAR(24) NOT NULL,
  \`revision\` DOUBLE NOT NULL,
  \`changes\` JSON NOT NULL,
  \`created_at_ms\` DOUBLE NULL,
  \`due_at_ms\` DOUBLE NULL,
  PRIMARY KEY (\`catalog_id\`, \`revision\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
