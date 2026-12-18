import type { OceanBaseDdlMigration } from './types';

/**
 * 开源主仓 OceanBase（4.3+ / SeekDB MySQL 兼容模式）版本化 DDL 迁移注册表。
 *
 * 不可变与兼容性红线：
 * - 已发布的迁移严禁原地修改 `up` 语句，也不得直接导入可变的 `oceanbase/table.ts` DDL 常量
 *   （必须冻结对应版本的 SQL 快照；否则后续扩列修改 `table.ts` 会立即触发已部署环境 SHA-256 `checksum_mismatch`）；
 * - Phase 1B 迁移必须严格按 `PHASE1B_OCEANBASE_MIGRATION_SLOTS` 预分配的 `id` 与 `datasource` 升序插入
 *   （`OB-1`: `20261215_0100_infra_locks` .. `OB-20`: `20261215_2000_dataset_datas_qa`），
 *   并在 `up` 中冻结与该版本 `oceanbase/table.ts` 一致的建表 SQL；
 * - 后续增量表结构变更按 `YYYYMMDD_NNNN_<slug>` 严格递增追加新版本 `ALTER` 迁移（Expand-Contract），
 *   避免破坏性删列/删表阻断旧版本二进制回滚。
 */
export const coreOceanBaseDdlMigrations: readonly OceanBaseDdlMigration[] = [
  {
    id: '20261208_0001_app_registrations',
    datasource: 'main',
    description: 'Create app_registrations table (Pilot 0)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`app_registrations\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NULL,
  \`created_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_reg_team\` (\`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_0400_migration_ai_models',
    datasource: 'main',
    description:
      'Create system_migration_states, system_migration_failed_records, model_status_probe_records, ai_default_models, and ai_models tables (PR OB-4)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`system_migration_states\` (
  \`_id\` VARCHAR(191) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`run_id\` VARCHAR(128) NULL,
  \`heartbeat_at\` DATETIME(3) NULL,
  \`lease_expire_at\` DATETIME(3) NULL,
  \`checkpoint\` JSON NULL,
  \`progress\` JSON NULL,
  \`result\` JSON NULL,
  \`last_error\` JSON NULL,
  \`started_at\` DATETIME(3) NULL,
  \`last_started_at\` DATETIME(3) NULL,
  \`completed_at\` DATETIME(3) NULL,
  \`created_at\` DATETIME(3) NULL,
  \`updated_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_migration_failed_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`migration_id\` VARCHAR(191) NOT NULL,
  \`run_id\` VARCHAR(128) NOT NULL,
  \`stage_key\` VARCHAR(191) NOT NULL,
  \`data\` JSON NOT NULL,
  \`reason\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sys_mig_failed_mig_stage\` (\`migration_id\`, \`stage_key\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`model_status_probe_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`model_id\` VARCHAR(255) NOT NULL,
  \`name\` VARCHAR(255) NULL,
  \`model\` VARCHAR(255) NOT NULL,
  \`provider\` VARCHAR(255) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`latency_ms\` DOUBLE NULL,
  \`attempts\` DOUBLE NULL,
  \`error\` TEXT NULL,
  \`started_at\` DATETIME(3) NULL,
  \`request_started_at\` DATETIME(3) NULL,
  \`request_ended_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_model_probe_model_ended\` (\`model_id\`, \`request_ended_at\`),
  KEY \`fg_model_probe_ended_at\` (\`request_ended_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ai_default_models\` (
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
  KEY \`fg_ai_model_cat_pending\` (\`has_pending_scans\`, \`scope\`, \`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ai_models\` (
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
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
