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
    id: '20261215_0600_openapi_mcp_chat_pref',
    datasource: 'main',
    description:
      'Create openapi_tags, openapis, openapi_key_tags, mcp_keys, mcp_key_apps, chat_settings, chat_setting_quick_apps, chat_favourite_apps, and chat_favourite_app_tags tables',
    up: [
      `CREATE TABLE IF NOT EXISTS \`openapi_tags\` (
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
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`openapis\` (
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
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`openapi_key_tags\` (
  \`key_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`key_id\`, \`tag_id\`),
  KEY \`fg_okt_key_seq\` (\`key_id\`, \`seq\`),
  KEY \`fg_okt_tag_key\` (\`tag_id\`, \`key_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`mcp_keys\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(255) NOT NULL,
  \`key\` VARCHAR(255) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`auth_proxy\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_mcp_keys_key\` (\`key\`),
  KEY \`fg_mcp_keys_team_tmb_id\` (\`team_id\`, \`tmb_id\`, \`_id\`),
  KEY \`fg_mcp_keys_team_id\` (\`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`mcp_key_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`mcp_key_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  \`app_name\` VARCHAR(255) NULL,
  \`tool_name\` VARCHAR(255) NULL,
  \`description\` TEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_mka_key_seq\` (\`mcp_key_id\`, \`seq\`),
  KEY \`fg_mka_app_key\` (\`app_id\`, \`mcp_key_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`chat_settings\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`enable_home\` TINYINT(1) NULL DEFAULT 1,
  \`slogan\` TEXT NULL,
  \`dialog_tips\` TEXT NULL,
  \`selected_tools\` JSON NULL,
  \`home_tab_title\` VARCHAR(255) NULL,
  \`wide_logo_url\` TEXT NULL,
  \`square_logo_url\` TEXT NULL,
  \`favourite_tags\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cs_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`chat_setting_quick_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`setting_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_csqa_setting_seq\` (\`setting_id\`, \`seq\`),
  KEY \`fg_csqa_app_setting\` (\`app_id\`, \`setting_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`chat_favourite_apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`order\` DOUBLE NULL DEFAULT 10000000,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_cfa_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`chat_favourite_app_tags\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`favourite_app_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(255) NOT NULL,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cfat_fav_seq\` (\`favourite_app_id\`, \`seq\`),
  KEY \`fg_cfat_tag_fav\` (\`tag_id\`, \`favourite_app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
