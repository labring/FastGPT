import type { GeneratedAlways } from 'kysely';

export const AIModelTableName = 'ai_models';

export type AIModelOceanBaseRow = {
  _id: string;
  model: string;
  model_hash: GeneratedAlways<string>;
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
  system_active_model_hash: GeneratedAlways<string | null>;
  member_active_tmb_id: GeneratedAlways<string | null>;
  member_active_model_hash: GeneratedAlways<string | null>;
};

export type AIModelDatabase = {
  ai_models: AIModelOceanBaseRow;
};

/**
 * AIModel（`ai_models`）表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `provider`/`model`/`name`/`request_url`/`request_auth` 对齐业务 Schema 无长度上限约束，采用 `MEDIUMTEXT` 防止合法值截断；
 * - 通过 `SHA2(..., 256)` 生成的 `model_hash` 与虚拟活跃键列 `system_active_model_hash` / `member_active_model_hash`
 *   完整保留任意长度模型标识及尾部空格的唯一性（等价映射 MongoDB 两条部分唯一索引），避免前缀索引造成长标识误撞；
 * - 虚拟生成列 `member_active_tmb_id`（缺失 `tmb_id` 归一化为 `''`）等价映射团队成员作用域活跃模型唯一约束；
 * - 通过 `null_fields` JSON 标记列保留可选字段显式 `null` 与缺省 `undefined` 的三态区分；
 * - 显式声明 `utf8mb4_bin` 区分大小写。
 */
export const AI_MODEL_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ai_models\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`model\` MEDIUMTEXT NOT NULL,
  \`model_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`model\`, 256)) STORED NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`provider\` MEDIUMTEXT NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`scope\` VARCHAR(32) NULL DEFAULT 'system',
  \`sort_order\` DOUBLE NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`is_active\` TINYINT(1) NULL,
  \`is_upcoming_deprecation\` TINYINT(1) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`request_url\` MEDIUMTEXT NULL,
  \`request_auth\` MEDIUMTEXT NULL,
  \`test_mode\` TINYINT(1) NULL,
  \`pricing\` JSON NULL,
  \`config\` JSON NULL,
  \`null_fields\` JSON NULL,
  \`system_active_model_hash\` CHAR(64) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'system' AND \`delete_time\` IS NULL THEN SHA2(\`model\`, 256) ELSE NULL END) VIRTUAL,
  \`member_active_tmb_id\` VARCHAR(24) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'team' AND \`delete_time\` IS NULL THEN COALESCE(\`tmb_id\`, '') ELSE NULL END) VIRTUAL,
  \`member_active_model_hash\` CHAR(64) GENERATED ALWAYS AS (CASE WHEN \`scope\` = 'team' AND \`delete_time\` IS NULL THEN SHA2(\`model\`, 256) ELSE NULL END) VIRTUAL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ai_model_system_name\` (\`system_active_model_hash\`),
  UNIQUE KEY \`fg_ai_model_member_name\` (\`member_active_tmb_id\`, \`member_active_model_hash\`),
  KEY \`fg_ai_model_scope_team_del_model\` (\`scope\`, \`team_id\`, \`delete_time\`, \`model_hash\`),
  KEY \`fg_ai_model_scope_del_model\` (\`scope\`, \`delete_time\`, \`model_hash\`),
  KEY \`fg_ai_model_scope_team_del_id\` (\`scope\`, \`team_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_ai_model_scope_del_id\` (\`scope\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
