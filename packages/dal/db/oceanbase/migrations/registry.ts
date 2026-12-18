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
    id: '20261215_0701_tracks_main',
    datasource: 'main',
    description: 'Create tracks table (PR OB-7)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`tracks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`event\` VARCHAR(64) NOT NULL,
  \`event_id\` VARCHAR(255) NULL,
  \`uid\` VARCHAR(255) NULL,
  \`team_id\` VARCHAR(255) NULL,
  \`tmb_id\` VARCHAR(255) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`dataset_id\` VARCHAR(255) NULL,
  \`count_bucket_key\` VARCHAR(64) NULL,
  \`data\` JSON NULL,
  \`share_brand_exposure_event_id\` VARCHAR(255) GENERATED ALWAYS AS (
    IF(\`event\` = 'app.share.brand.exposure', \`event_id\`, NULL)
  ) VIRTUAL,
  \`wf_builder_click_bucket\` VARCHAR(32) GENERATED ALWAYS AS (
    IF(
      \`event\` = 'app.workflow.builder.click',
      IFNULL(DATE_FORMAT(\`create_time\`, '%Y-%m-%d %H:%i:%s.%f'), 'null'),
      NULL
    )
  ) VIRTUAL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_trk_share_exposure_uq\` (\`share_brand_exposure_event_id\`),
  UNIQUE KEY \`fg_trk_wf_click_uq\` (\`wf_builder_click_bucket\`),
  UNIQUE KEY \`fg_trk_count_bucket_uq\` (\`count_bucket_key\`),
  KEY \`fg_trk_evt\` (\`event\`),
  KEY \`fg_trk_ds_search\` (\`event\`, \`team_id\`, \`dataset_id\`, \`create_time\`),
  KEY \`fg_trk_evt_ct\` (\`event\`, \`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`
    ]
  },
  {
    id: '20261215_0702_telemetry_log',
    datasource: 'log',
    description: 'Create telemetry and log tables on log datasource (PR OB-7)',
    up: [
      `CREATE TABLE IF NOT EXISTS \`llm_request_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`request_id\` VARCHAR(512) NOT NULL,
  \`body\` JSON NOT NULL,
  \`response\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_llm_req_team_req\` (\`team_id\`, \`request_id\`),
  KEY \`fg_llm_req_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`operationlogs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`scope\` VARCHAR(32) NULL,
  \`timestamp\` DATETIME(3) NOT NULL,
  \`event\` VARCHAR(128) NOT NULL,
  \`resources\` JSON NULL,
  \`metadata\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_op_log_team_ts_id\` (\`team_id\`, \`timestamp\`, \`_id\`),
  KEY \`fg_op_log_team_tmb_evt\` (\`team_id\`, \`tmb_id\`, \`event\`),
  KEY \`fg_op_log_evt_id\` (\`event\`, \`_id\`),
  KEY \`fg_op_log_ts_team\` (\`timestamp\`, \`team_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ops_perf_buckets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`granularity\` VARCHAR(16) NOT NULL,
  \`bucket_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`dim_key\` VARCHAR(512) NOT NULL,
  \`dim_search_mode\` VARCHAR(32) NULL,
  \`dim_index_scale\` VARCHAR(32) NULL,
  \`dims\` JSON NULL,
  \`total\` JSON NULL,
  \`stages\` JSON NULL,
  \`metrics\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ops_perf_bkt_uq\` (\`domain\`, \`granularity\`, \`bucket_time\`, \`dim_key\`),
  KEY \`fg_ops_perf_bkt_dom_g_bt\` (\`domain\`, \`granularity\`, \`bucket_time\`),
  KEY \`fg_ops_perf_bkt_dom_dims\` (\`domain\`, \`granularity\`, \`dim_search_mode\`, \`dim_index_scale\`, \`bucket_time\`),
  KEY \`fg_ops_perf_bkt_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ops_perf_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`reason\` VARCHAR(32) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`error_code\` VARCHAR(64) NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`resource_ids\` JSON NULL,
  \`total_ms\` DOUBLE NOT NULL,
  \`dim_search_mode\` VARCHAR(32) NULL,
  \`dim_index_scale\` VARCHAR(32) NULL,
  \`dims\` JSON NULL,
  \`stages\` JSON NULL,
  \`detail\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ops_perf_evt_dom_ct_id\` (\`domain\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_dom_rsn_ct_id\` (\`domain\`, \`reason\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_dom_team_ct\` (\`domain\`, \`team_id\`, \`create_time\`),
  KEY \`fg_ops_perf_evt_dom_dims_ct\` (\`domain\`, \`dim_search_mode\`, \`dim_index_scale\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ops_perf_event_resources\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`event_id\` VARCHAR(24) NOT NULL,
  \`domain\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`resource_id\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ops_perf_evt_res_uq\` (\`event_id\`, \`resource_id\`),
  KEY \`fg_ops_perf_evt_res_lookup\` (\`domain\`, \`resource_id\`, \`create_time\`, \`event_id\`),
  KEY \`fg_ops_perf_evt_res_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`app_chat_logs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`chat_id\` VARCHAR(1024) NOT NULL,
  \`user_id\` TEXT NOT NULL,
  \`active_chat_key\` VARCHAR(64) NULL,
  \`publish_source_type\` VARCHAR(64) NULL,
  \`publish_source_id\` VARCHAR(24) NULL,
  \`source\` VARCHAR(64) NOT NULL,
  \`source_name\` VARCHAR(255) NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  \`chat_item_count\` DOUBLE NULL DEFAULT 0,
  \`error_count\` DOUBLE NULL DEFAULT 0,
  \`total_points\` DOUBLE NULL DEFAULT 0,
  \`total_input_tokens\` DOUBLE NULL DEFAULT 0,
  \`total_output_tokens\` DOUBLE NULL DEFAULT 0,
  \`good_feedback_count\` DOUBLE NULL DEFAULT 0,
  \`bad_feedback_count\` DOUBLE NULL DEFAULT 0,
  \`total_response_time\` DOUBLE NULL DEFAULT 0,
  \`is_first_chat\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_acl_active_chat_uq\` (\`active_chat_key\`),
  KEY \`fg_acl_team_app_ut_usr\` (\`team_id\`, \`app_id\`, \`update_time\`, \`user_id\`(191)),
  KEY \`fg_acl_first_ct\` (\`is_first_chat\`, \`team_id\`, \`app_id\`, \`source\`, \`create_time\`),
  KEY \`fg_acl_usr_ct\` (\`team_id\`, \`app_id\`, \`user_id\`(191), \`create_time\`),
  KEY \`fg_acl_chat_ut\` (\`team_id\`, \`app_id\`, \`chat_id\`(191), \`update_time\`, \`_id\`),
  KEY \`fg_acl_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`,
      `CREATE TABLE IF NOT EXISTS \`ops_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`level\` VARCHAR(32) NOT NULL,
  \`operation\` VARCHAR(64) NOT NULL,
  \`category\` VARCHAR(64) NOT NULL,
  \`resource_type\` VARCHAR(64) NULL,
  \`resource_id\` VARCHAR(255) NULL,
  \`source_type\` VARCHAR(64) NULL,
  \`source_id\` VARCHAR(255) NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`user_id\` VARCHAR(128) NULL,
  \`message\` TEXT NOT NULL,
  \`trace_id\` VARCHAR(128) NULL,
  \`detail\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ops_evt_expire\` (\`expire_at\`),
  KEY \`fg_ops_evt_dom_ct_id\` (\`domain\`, \`created_at\`, \`_id\`),
  KEY \`fg_ops_evt_dom_res_ct_id\` (\`domain\`, \`resource_id\`, \`created_at\`, \`_id\`),
  KEY \`fg_ops_evt_dom_cat_ct_id\` (\`domain\`, \`category\`, \`created_at\`, \`_id\`)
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
  }
];
