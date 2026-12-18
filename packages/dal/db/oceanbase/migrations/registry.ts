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
    id: '20261215_0300_plugin_config',
    datasource: 'main',
    description: 'Create plugin and system config tables (PR OB-3)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`plugin_tool_secrets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`source\` VARCHAR(128) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  \`description\` TEXT NULL,
  \`secrets_val\` JSON NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_pts_owner_name_uniq\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`name\`),
  KEY \`fg_pts_owner_tool\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_pts_team_src_plugin\` (\`team_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_instance_configs\` (
  \`_id\` VARCHAR(64) NOT NULL,
  \`domain\` VARCHAR(64) NULL,
  \`domain_uniq_key\` VARCHAR(64) GENERATED ALWAYS AS (COALESCE(\`domain\`, '')) STORED,
  \`schema_version\` INT NULL DEFAULT 1,
  \`revision\` INT NULL,
  \`overrides\` JSON NULL,
  \`explicit_default_paths\` JSON NULL,
  \`updated_by\` JSON NULL,
  \`created_at\` DATETIME(3) NULL,
  \`updated_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sys_cfg_domain_uniq\` (\`domain_uniq_key\`),
  KEY \`fg_sys_cfg_domain\` (\`domain\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_moderation_plugins\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`source\` VARCHAR(128) NOT NULL DEFAULT 'system',
  \`version\` VARCHAR(64) NULL,
  \`enabled\` TINYINT(1) NULL DEFAULT 0,
  \`secrets_val\` JSON NULL,
  \`deleted\` TINYINT(1) NULL DEFAULT 0,
  \`deleted_at\` DATETIME(3) NULL,
  \`deleted_by_tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_smp_plugin_source_uniq\` (\`plugin_id\`, \`source\`),
  KEY \`fg_smp_enabled_update\` (\`enabled\`, \`update_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_plugin_tools\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`status\` TINYINT NULL DEFAULT 1,
  \`origin_cost\` DOUBLE NULL DEFAULT 0,
  \`current_cost\` DOUBLE NULL DEFAULT 0,
  \`has_token_fee\` TINYINT(1) NULL DEFAULT 0,
  \`system_key_cost\` DOUBLE NULL DEFAULT 0,
  \`plugin_order\` DOUBLE NULL,
  \`promote_tags\` JSON NULL,
  \`hide_tags\` JSON NULL,
  \`secrets_val\` JSON NULL,
  \`secrets_disabled\` TINYINT(1) NOT NULL DEFAULT 0,
  \`input_list_val\` JSON NULL,
  \`associated_plugin_id\` VARCHAR(128) NULL,
  \`custom_config\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sys_tool_plugin_id_uniq\` (\`plugin_id\`),
  KEY \`fg_sys_tool_assoc_plugin\` (\`associated_plugin_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_plugin_tool_tags\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(255) NOT NULL,
  \`tag_name\` JSON NULL,
  \`tag_order\` DOUBLE NULL DEFAULT 0,
  \`is_system\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_spt_tag_id_uniq\` (\`tag_id\`),
  KEY \`fg_spt_tag_order\` (\`tag_order\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_installed_plugins\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`plugin_type\` VARCHAR(32) NULL DEFAULT 'tool',
  \`plugin_id\` VARCHAR(512) NOT NULL,
  \`version\` VARCHAR(128) NULL,
  \`etag\` VARCHAR(255) NULL,
  \`install_source\` VARCHAR(64) NULL,
  \`status\` VARCHAR(32) NULL,
  \`package_source\` JSON NULL,
  \`confirmed_permissions\` JSON NULL,
  \`permissions_confirmed_at\` DATETIME(3) NULL,
  \`installed_by_tmb_id\` VARCHAR(64) NULL,
  \`installed_at\` DATETIME(3) NULL,
  \`updated_by_tmb_id\` VARCHAR(64) NULL,
  \`updated_at\` DATETIME(3) NULL,
  \`deleted_by_tmb_id\` VARCHAR(64) NULL,
  \`deleted_at\` DATETIME(3) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`installed\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tip_team_plugin_uniq\` (\`team_id\`, \`plugin_id\`),
  KEY \`fg_tip_team_status_upd\` (\`team_id\`, \`status\`, \`update_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
