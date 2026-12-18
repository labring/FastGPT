import type { GeneratedAlways } from 'kysely';

export const AIModelTableName = 'ai_models';

export type AIModelOceanBaseRow = {
  _id: string;
  model: string;
  type: string;
  provider: string;
  name: string;
  scope: string | null;
  sort_order: number | null;
  tmb_id: string | null;
  team_id: string | null;
  is_active: number | null;
  is_upcoming_deprecation: number | null;
  delete_time: Date | null;
  request_url: string | null;
  request_auth: string | null;
  test_mode: number | null;
  pricing: unknown;
  config: unknown;
  null_fields: unknown;
  system_active_model: GeneratedAlways<string | null>;
  member_active_tmb_id: GeneratedAlways<string | null>;
  member_active_model: GeneratedAlways<string | null>;
};

export type AIModelDatabase = {
  ai_models: AIModelOceanBaseRow;
};

/**
 * AIModel（`ai_models`）表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 通过虚拟生成列 `system_active_model` 等价映射 MongoDB 系统作用域活跃模型部分唯一索引
 *   `{ scope: 'system', deleteTime: null }`；
 * - 通过虚拟生成列 `member_active_tmb_id`（缺失 `tmb_id` 归一化为 `''`）与 `member_active_model`
 *   等价映射 MongoDB 团队成员作用域活跃模型部分唯一索引 `{ scope: 'team', deleteTime: null }`，
 *   确保 `tmbId: null` 与软删除后同名复用语义与 MongoDB 100% 一致；
 * - 通过 `null_fields` JSON 标记列保留可选字段显式 `null` 与缺省 `undefined` 的三态区分；
 * - 显式声明 `utf8mb4_bin` 区分大小写。
 */
export const AI_MODEL_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ai_models\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`model\` VARCHAR(255) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`provider\` VARCHAR(128) NOT NULL,
  \`name\` VARCHAR(255) NOT NULL,
  \`scope\` VARCHAR(32) NULL DEFAULT 'system',
  \`sort_order\` DOUBLE NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`is_active\` TINYINT(1) NULL,
  \`is_upcoming_deprecation\` TINYINT(1) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`request_url\` TEXT NULL,
  \`request_auth\` TEXT NULL,
  \`test_mode\` TINYINT(1) NULL,
  \`pricing\` JSON NULL,
  \`config\` JSON NULL,
  \`null_fields\` JSON NULL,
  \`system_active_model\` VARCHAR(255) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'system' AND \`delete_time\` IS NULL THEN \`model\` ELSE NULL END) VIRTUAL,
  \`member_active_tmb_id\` VARCHAR(24) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'team' AND \`delete_time\` IS NULL THEN COALESCE(\`tmb_id\`, '') ELSE NULL END) VIRTUAL,
  \`member_active_model\` VARCHAR(255) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'team' AND \`delete_time\` IS NULL THEN \`model\` ELSE NULL END) VIRTUAL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ai_model_system_name\` (\`system_active_model\`),
  UNIQUE KEY \`fg_ai_model_member_name\` (\`member_active_tmb_id\`, \`member_active_model\`),
  KEY \`fg_ai_model_scope_team_del_model\` (\`scope\`, \`team_id\`, \`delete_time\`, \`model\`),
  KEY \`fg_ai_model_scope_del_model\` (\`scope\`, \`delete_time\`, \`model\`),
  KEY \`fg_ai_model_del_time\` (\`delete_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
