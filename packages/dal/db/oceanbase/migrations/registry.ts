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
    id: '20261215_0100_infra_locks',
    datasource: 'main',
    description:
      'Create buffer_tts, system_timer_locks, system_count_limits, tmp_datas, images tables (PR OB-1)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`buffer_tts\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`buffer_id\` MEDIUMBLOB NOT NULL,
  \`buffer_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`buffer_id\`, 256)) STORED NOT NULL,
  \`text\` MEDIUMTEXT NOT NULL,
  \`text_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`text\`, 256)) STORED,
  \`buffer\` LONGBLOB NOT NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_buffer_tts_key_create_time\` (\`buffer_id_hash\`, \`text_hash\`, \`create_time\`, \`_id\`),
  KEY \`fg_buffer_tts_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_timer_locks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timer_id\` MEDIUMBLOB NOT NULL,
  \`timer_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`timer_id\`, 256)) STORED NOT NULL,
  \`timer_id_rev\` VARBINARY(191) GENERATED ALWAYS AS (REVERSE(RIGHT(\`timer_id\`, 191))) STORED NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`owner_token\` MEDIUMBLOB NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_timer_locks_timer_id\` (\`timer_id_hash\`),
  KEY \`fg_timer_locks_timer_id_rev\` (\`timer_id_rev\`),
  KEY \`fg_timer_locks_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_count_limits\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type\` MEDIUMBLOB NOT NULL,
  \`type_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`type\`, 256)) STORED NOT NULL,
  \`key\` MEDIUMBLOB NOT NULL,
  \`key_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`key\`, 256)) STORED NOT NULL,
  \`count\` DOUBLE NULL,
  \`create_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_count_limits_type_key\` (\`type_hash\`, \`key_hash\`),
  KEY \`fg_count_limits_key\` (\`key_hash\`, \`_id\`),
  KEY \`fg_count_limits_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`tmp_datas\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`data_id\` MEDIUMBLOB NOT NULL,
  \`data_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`data_id\`, 256)) STORED NOT NULL,
  \`data\` JSON NULL,
  \`expire_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmp_datas_data_id\` (\`data_id_hash\`),
  KEY \`fg_tmp_datas_data_id_prefix\` (\`data_id\`(191)),
  KEY \`fg_tmp_datas_expire_at\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`images\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`related_id\` VARBINARY(2048) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`binary\` LONGBLOB NULL,
  \`metadata\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_images_expired_time\` (\`expired_time\`),
  KEY \`fg_images_team_related\` (\`team_id\`, \`related_id\`),
  KEY \`fg_images_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_0200_s3_moderation',
    datasource: 'main',
    description:
      'Create s3_download_aliases, s3_upload_sessions, s3_ttls, and system_moderation_records tables (PR OB-2)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`s3_download_aliases\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`alias_id\` VARCHAR(128) NOT NULL,
  \`alias_key\` VARCHAR(128) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`object_key\` VARCHAR(1024) NOT NULL,
  \`filename\` VARCHAR(1024) NULL,
  \`response_content_type\` VARCHAR(255) NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  \`last_issued_at\` DATETIME(3) NOT NULL,
  \`purge_at\` DATETIME(3) NOT NULL,
  \`disabled_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_s3_da_alias_id\` (\`alias_id\`),
  UNIQUE KEY \`fg_s3_da_alias_key\` (\`alias_key\`),
  KEY \`fg_s3_da_purge_at\` (\`purge_at\`),
  KEY \`fg_s3_da_bucket_obj\` (\`bucket_name\`, \`object_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`s3_upload_sessions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`token_hash\` VARCHAR(128) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`object_key\` VARCHAR(1024) NOT NULL,
  \`max_size\` BIGINT NOT NULL,
  \`upload_policy\` JSON NOT NULL,
  \`file_hint\` JSON NULL,
  \`metadata\` JSON NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expires_at\` DATETIME(3) NOT NULL,
  \`used_at\` DATETIME(3) NULL,
  \`revoked_at\` DATETIME(3) NULL,
  \`multipart_upload_id\` VARCHAR(512) NULL,
  \`multipart_part_size\` BIGINT NULL,
  \`multipart_total_size\` BIGINT NULL,
  \`multipart_status\` VARCHAR(32) NULL,
  \`multipart_completion_attempt_id\` VARCHAR(128) NULL,
  \`multipart_completing_at\` DATETIME(3) NULL,
  \`multipart_completed_at\` DATETIME(3) NULL,
  \`multipart_aborted_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_s3_us_token_hash\` (\`token_hash\`),
  KEY \`fg_s3_us_expires_at\` (\`expires_at\`),
  KEY \`fg_s3_us_bucket_obj\` (\`bucket_name\`, \`object_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`s3_ttls\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`minio_key\` VARCHAR(1024) NULL,
  \`keys_json\` JSON NULL,
  \`prefix_key\` VARCHAR(1024) NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  \`multipart_upload_id\` VARCHAR(512) NULL,
  \`multipart_json\` JSON NULL,
  \`deleting\` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_s3_ttls_expired_time_id\` (\`expired_time\`, \`_id\`),
  KEY \`fg_s3_ttls_bucket_key\` (\`bucket_name\`, \`minio_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`system_moderation_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`app_id\` VARCHAR(128) NULL,
  \`stage\` VARCHAR(64) NOT NULL,
  \`verdict\` VARCHAR(64) NOT NULL,
  \`action_taken\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`detail\` JSON NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_mod_rec_ctime_id\` (\`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_team_ctime_id\` (\`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_verdict_ctime_id\` (\`verdict\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_stage_ctime_id\` (\`stage\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_app_ctime_id\` (\`app_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_mod_rec_action_ctime_id\` (\`action_taken\`, \`create_time\`, \`_id\`)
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
  \`normalized_name\` VARCHAR(512) NOT NULL,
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
  \`api_key\` VARCHAR(512) NOT NULL,
  \`type\` VARCHAR(32) NULL DEFAULT 'personal',
  \`create_time\` DATETIME(3) NULL,
  \`last_used_time\` DATETIME(3) NULL,
  \`app_id\` VARCHAR(64) NULL,
  \`app_name\` TEXT NULL,
  \`auth_proxy\` TINYINT(1) NULL DEFAULT 0,
  \`disabled\` TINYINT(1) NULL DEFAULT 0,
  \`name\` VARCHAR(255) NULL DEFAULT 'Api Key',
  \`usage_points\` DOUBLE NULL DEFAULT 0,
  \`limit_config\` JSON NULL,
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
  \`key\` VARCHAR(512) NOT NULL,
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
  \`home_tab_title\` TEXT NULL,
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
  \`tag_id\` TEXT NOT NULL,
  \`tag_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`tag_id\`, 256)) STORED,
  \`seq\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_cfat_fav_seq\` (\`favourite_app_id\`, \`seq\`),
  KEY \`fg_cfat_tag_hash_fav\` (\`tag_id_hash\`, \`favourite_app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_0800_dataset_tags_synonyms',
    datasource: 'main',
    description:
      'Create dataset_collection_tags_v2, dataset_collection_tag_v2_options, dataset_synonyms, and dataset_synonym_mappings tables (PR OB-8)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`dataset_collection_tags_v2\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`tag\` MEDIUMTEXT NOT NULL,
  \`tag_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`tag\`, 256)) STORED,
  \`tag_type\` VARCHAR(32) NULL,
  \`from_migration\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_tag_v2_team_ds_tag_hash\` (\`team_id\`, \`dataset_id\`, \`tag_hash\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`dataset_collection_tag_v2_options\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(24) NOT NULL,
  \`position\` INT NOT NULL,
  \`value\` MEDIUMTEXT NOT NULL,
  \`value_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`value\`, 256)) STORED,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ds_tag_v2_opt_tag_hash\` (\`tag_id\`, \`value_hash\`),
  KEY \`fg_ds_tag_v2_opt_tag_pos\` (\`tag_id\`, \`position\`, \`_id\`),
  KEY \`fg_ds_tag_v2_opt_team_ds\` (\`team_id\`, \`dataset_id\`, \`tag_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`dataset_synonyms\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`file_name\` MEDIUMTEXT NULL,
  \`size\` BIGINT NULL,
  \`upload_time\` DATETIME(3) NULL,
  \`uploader_id\` VARCHAR(24) NULL,
  \`version\` INT NOT NULL,
  \`enabled\` TINYINT(1) NULL,
  \`empty_versions\` JSON NULL,
  \`schema_version\` INT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_synonym_team_ds\` (\`team_id\`, \`dataset_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`dataset_synonym_mappings\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`logical_mapping_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`synonym_file_id\` VARCHAR(24) NOT NULL,
  \`file_version\` INT NOT NULL,
  \`standardized_term\` VARCHAR(512) NOT NULL,
  \`normalized_standardized_term\` VARCHAR(512) NOT NULL,
  \`synonym_terms\` JSON NULL,
  \`normalized_synonym_terms\` JSON NULL,
  \`all_terms\` MEDIUMTEXT NOT NULL,
  \`fingerprint\` VARCHAR(128) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ds_syn_map_team_ds_ver_term\` (\`team_id\`, \`dataset_id\`, \`file_version\`, \`normalized_standardized_term\`),
  UNIQUE KEY \`fg_ds_syn_map_team_ds_ver_lmid\` (\`team_id\`, \`dataset_id\`, \`file_version\`, \`logical_mapping_id\`),
  KEY \`fg_ds_syn_map_team_file\` (\`team_id\`, \`synonym_file_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1100_eval_sandbox',
    datasource: 'main',
    description: 'Create eval_items, evals, and agent_sandbox_instances_v3 tables (OB-11)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`eval_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`eval_id\` VARCHAR(24) NOT NULL,
  \`question\` MEDIUMTEXT NOT NULL,
  \`expected_response\` MEDIUMTEXT NOT NULL,
  \`history\` MEDIUMTEXT NULL,
  \`global_variables\` JSON NULL,
  \`response\` MEDIUMTEXT NULL,
  \`response_time\` DATETIME(3) NULL,
  \`status\` INT NULL DEFAULT 0,
  \`sort_priority\` TINYINT GENERATED ALWAYS AS (CASE WHEN \`error_message\` IS NOT NULL THEN 0 WHEN \`status\` = 1 THEN 1 WHEN \`status\` = 0 THEN 2 WHEN \`status\` = 2 THEN 3 ELSE 4 END) STORED,
  \`retry\` INT NULL DEFAULT 3,
  \`finish_time\` DATETIME(3) NULL,
  \`accuracy\` DOUBLE NULL,
  \`relevance\` DOUBLE NULL,
  \`semantic_accuracy\` DOUBLE NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`claim_expired_at\` DATETIME(3) NULL,
  \`claim_token\` VARCHAR(128) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_eval_item_eval_sort_id\` (\`eval_id\`, \`sort_priority\`, \`_id\`),
  KEY \`fg_eval_items_eval_status_id\` (\`eval_id\`, \`status\`, \`_id\`),
  KEY \`fg_eval_items_eval_id\` (\`eval_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`evals\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`usage_id\` VARCHAR(24) NOT NULL,
  \`eval_model_id\` VARCHAR(255) NULL,
  \`eval_model\` VARCHAR(255) NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`finish_time\` DATETIME(3) NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`dispatch_pending\` TINYINT(1) NULL,
  \`dispatch_digest\` VARCHAR(255) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_evals_team_create_id\` (\`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_tmb_create_id\` (\`team_id\`, \`tmb_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_id\` (\`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_sandbox_instances_v3\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`provider\` VARCHAR(64) NOT NULL DEFAULT 'opensandbox',
  \`instance_id\` VARCHAR(255) NULL,
  \`sandbox_id\` VARCHAR(191) NOT NULL,
  \`source_type\` VARCHAR(64) NOT NULL,
  \`source_id\` VARCHAR(191) NOT NULL,
  \`user_id\` VARCHAR(1024) NOT NULL,
  \`user_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`user_id\`, 256)) STORED NOT NULL,
  \`status\` VARCHAR(64) NOT NULL,
  \`last_active_at\` DATETIME(3) NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`limit_json\` JSON NULL,
  \`storage_json\` JSON NULL,
  \`workspace_claim_name\` VARCHAR(255) NULL,
  \`has_extra_volume_claims\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`storage_json\` IS NULL THEN 0 WHEN JSON_TYPE(\`storage_json\`) = 'OBJECT' AND (JSON_EXTRACT(\`storage_json\`, '$.volumes') IS NULL OR JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'NULL' OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'ARRAY' AND JSON_LENGTH(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 0) OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'ARRAY' AND JSON_LENGTH(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 1 AND JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0]')) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].name')) = 'STRING' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].name')) AS BINARY) = CAST('workspace' AS BINARY) AND (JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName') IS NULL OR JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) = 'NULL' OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) = 'STRING' AND (CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) AS BINARY) = CAST('' AS BINARY) OR CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) AS BINARY) = CAST(\`workspace_claim_name\` AS BINARY)))))) THEN 0 ELSE 1 END) STORED NOT NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`image\` JSON NULL,
  \`version_id\` VARCHAR(128) NULL,
  \`operation_id\` VARCHAR(128) NULL,
  \`operation_type\` VARCHAR(64) NULL,
  \`operation_phase\` VARCHAR(128) NULL,
  \`operation_previous_status\` VARCHAR(64) NULL,
  \`operation_started_at\` DATETIME(3) NULL,
  \`operation_heartbeat_at\` DATETIME(3) NULL,
  \`operation_failed_at\` DATETIME(3) NULL,
  \`operation_retry_after\` DATETIME(3) NULL,
  \`operation_error\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sb_v3_provider_sandbox\` (\`provider\`, \`sandbox_id\`),
  UNIQUE KEY \`fg_sb_v3_source_unique\` (\`source_type\`, \`source_id\`, \`user_id_hash\`),
  KEY \`fg_sb_v3_team_status\` (\`team_id\`, \`status\`),
  KEY \`fg_sb_v3_status_active\` (\`status\`, \`last_active_at\`),
  KEY \`fg_sb_v3_status_op_hb\` (\`status\`, \`operation_heartbeat_at\`),
  KEY \`fg_sb_v3_ws_claim\` (\`workspace_claim_name\`),
  KEY \`fg_sb_v3_extra_claims\` (\`has_extra_volume_claims\`),
  KEY \`fg_sb_v3_last_active\` (\`last_active_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1300_cancel_group_org',
    datasource: 'main',
    description:
      'Create account_cancellation, team_member_groups, team_group_members, team_orgs, team_org_members tables (OB-13)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`account_cancellation\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`requested_at\` DATETIME(3) NOT NULL,
  \`notification_status\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ac_user_id\` (\`user_id\`),
  KEY \`fg_ac_status_req\` (\`status\`, \`requested_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_member_groups\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`name_sha256\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`name\`, 256)) STORED NOT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmg_team_name\` (\`team_id\`, \`name_sha256\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_group_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`group_id\` VARCHAR(24) NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`role\` VARCHAR(32) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_tgm_group_id\` (\`group_id\`, \`_id\`),
  KEY \`fg_tgm_group_tmb\` (\`group_id\`, \`tmb_id\`),
  KEY \`fg_tgm_tmb_id\` (\`tmb_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_orgs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`path_id\` MEDIUMTEXT NOT NULL,
  \`path_id_sha256\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`path_id\`, 256)) STORED NOT NULL,
  \`path\` MEDIUMTEXT NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_torg_team_path_id\` (\`team_id\`, \`path_id_sha256\`),
  KEY \`fg_torg_team_path\` (\`team_id\`, \`path\`(191))
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_org_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`org_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tom_team_org_tmb\` (\`team_id\`, \`org_id\`, \`tmb_id\`),
  KEY \`fg_tom_team_tmb\` (\`team_id\`, \`tmb_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1400_resource_permissions',
    datasource: 'main',
    description: 'Create resource_permissions table (PR OB-14)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`resource_permissions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`resource_type\` VARCHAR(32) NOT NULL,
  \`resource_id\` VARBINARY(512) NOT NULL DEFAULT '',
  \`resource_id_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`resource_name\` VARBINARY(1020) NOT NULL DEFAULT '',
  \`resource_unique_name\` VARBINARY(1020) GENERATED ALWAYS AS (IF(LENGTH(\`resource_id\`) > 0, UNHEX(''), \`resource_name\`)) STORED NOT NULL,
  \`collaborator_type\` VARCHAR(16) NOT NULL,
  \`collaborator_id\` VARCHAR(24) NOT NULL,
  \`permission\` BIGINT NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_rp_uniq_res_clb\` (\`team_id\`, \`resource_type\`, \`resource_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_unique_name\`),
  KEY \`fg_rp_team_clb_type_id\` (\`team_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`_id\`, \`resource_id\`),
  KEY \`fg_rp_clb_type_res_team\` (\`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`resource_id\`, \`team_id\`),
  KEY \`fg_rp_team_type_res_id\` (\`team_id\`, \`resource_type\`, \`resource_id\`, \`_id\`),
  KEY \`fg_rp_type_res\` (\`resource_type\`, \`resource_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1500_identity_team_core',
    datasource: 'main',
    description: 'Create users, teams, team_members, and user_external_accounts tables (PR OB-15)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`users\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NULL,
  \`status_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`username\` MEDIUMTEXT NOT NULL,
  \`username_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`username\`, 256)) STORED,
  \`password\` VARCHAR(255) NULL,
  \`password_update_time\` DATETIME(3) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`openai_account\` JSON NULL,
  \`timezone\` VARCHAR(64) NULL,
  \`language\` VARCHAR(32) NULL,
  \`last_login_tmb_id\` VARCHAR(24) NULL,
  \`fastgpt_sem\` JSON NULL,
  \`phone_prefix\` INT NULL,
  \`contact\` VARCHAR(255) NULL,
  \`contact_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`tags\` JSON NULL,
  \`meta\` JSON NULL,
  \`wecom_license_activated\` TINYINT(1) NULL,
  \`avatar\` VARCHAR(1024) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_users_username\` (\`username_hash\`),
  KEY \`fg_users_status_id\` (\`status\`, \`_id\`),
  KEY \`fg_users_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`teams\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(255) NULL,
  \`owner_id\` VARCHAR(24) NULL,
  \`avatar\` VARCHAR(1024) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`balance\` DOUBLE NULL,
  \`last_export_dataset_time\` DATETIME(3) NULL,
  \`last_website_sync_time\` DATETIME(3) NULL,
  \`openai_account\` JSON NULL,
  \`external_workflow_variables\` JSON NULL,
  \`notification_account\` VARCHAR(255) NULL,
  \`notification_account_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`meta\` JSON NULL,
  \`wecom_corp_id\` VARCHAR(128) NULL,
  \`wecom_corp_id_uk\` VARCHAR(80) NOT NULL,
  \`wecom_permanent_code\` VARCHAR(512) NULL,
  \`wecom_license_capacity\` BIGINT NULL,
  \`wecom_license_pending_capacity\` BIGINT NULL,
  \`delete_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_teams_wecom_corp_id\` (\`wecom_corp_id_uk\`),
  KEY \`fg_teams_owner_create_id\` (\`owner_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_teams_create_id\` (\`create_time\`, \`_id\`),
  KEY \`fg_teams_delete_time_id\` (\`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`team_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`avatar\` VARCHAR(1024) NULL,
  \`name\` MEDIUMTEXT NULL,
  \`name_sort_key\` VARBINARY(1024) NULL,
  \`is_set_member_name\` TINYINT(1) NULL,
  \`status\` VARCHAR(32) NULL,
  \`status_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`forbidden_before_pending_leave\` TINYINT(1) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`last_switch_time\` DATETIME(3) NULL,
  \`role\` VARCHAR(32) NULL,
  \`role_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmb_user_team\` (\`user_id\`, \`team_id\`),
  KEY \`fg_tmb_team_id\` (\`team_id\`, \`_id\`),
  KEY \`fg_tmb_team_status_sort\` (\`team_id\`, \`status\`, \`name_sort_key\`, \`_id\`),
  KEY \`fg_tmb_team_role\` (\`team_id\`, \`role\`),
  KEY \`fg_tmb_user_status_switch\` (\`user_id\`, \`status\`, \`last_switch_time\`, \`team_id\`),
  KEY \`fg_tmb_user_status_create\` (\`user_id\`, \`status\`, \`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`user_external_accounts\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`external_id\` MEDIUMTEXT NOT NULL,
  \`external_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`external_id\`, 256)) STORED,
  \`raw_username\` MEDIUMTEXT NULL,
  \`bound_at\` DATETIME(3) NOT NULL,
  \`last_login_at\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_user_acct_identity_uq\` (\`type\`, \`external_id_hash\`),
  KEY \`fg_user_acct_user_type_idx\` (\`user_id\`, \`type\`),
  KEY \`fg_user_acct_type_user_idx\` (\`type\`, \`user_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_1800_agent_skills',
    datasource: 'main',
    description: 'Create agent_skills_versions, agent_skills and agent_skill_categories tables',
    up: [
      `CREATE TABLE IF NOT EXISTS \`agent_skills_versions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`version_name\` MEDIUMTEXT NULL,
  \`storage_key\` MEDIUMTEXT NOT NULL,
  \`runtime_skills_json\` JSON NULL,
  \`import_source_json\` JSON NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_asv_skill_ctime_id\` (\`skill_id\`, \`created_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_skills\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(64) NULL,
  \`type\` VARCHAR(64) NULL,
  \`inherit_permission\` TINYINT(1) NULL DEFAULT 1,
  \`source\` VARCHAR(64) NULL,
  \`name\` MEDIUMTEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`is_deleted\` TINYINT(1) GENERATED ALWAYS AS (IF(\`delete_time\` IS NOT NULL, 1, 0)) STORED NOT NULL,
  \`current_version_id\` VARCHAR(24) NULL,
  \`current_runtime_skills_json\` JSON NULL,
  \`creation_status\` VARCHAR(64) NULL,
  \`creation_error\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_as_team_del_id\` (\`team_id\`, \`is_deleted\`, \`_id\`),
  KEY \`fg_as_team_parent_del\` (\`team_id\`, \`parent_id\`, \`is_deleted\`, \`_id\`),
  KEY \`fg_as_src_team_ctime\` (\`is_deleted\`, \`source\`, \`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_as_src_team_utime\` (\`is_deleted\`, \`source\`, \`team_id\`, \`update_time\`, \`_id\`),
  KEY \`fg_as_del_src_id\` (\`is_deleted\`, \`source\`, \`_id\`),
  KEY \`fg_as_pending_create\` (\`creation_status\`, \`source\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`agent_skill_categories\` (
  \`skill_id\` VARCHAR(24) NOT NULL,
  \`category\` VARCHAR(64) NOT NULL,
  \`position\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`skill_id\`, \`position\`),
  KEY \`fg_asc_cat_skill\` (\`category\`, \`skill_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  }
];
