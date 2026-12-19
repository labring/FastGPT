export const TeamSubscriptionTableName = 'team_subscriptions';

export type TeamSubscriptionOceanBaseRow = {
  _id: string;
  team_id: string;
  type: string;
  start_time: Date | null;
  expired_time: Date | null;
  current_mode: string | null;
  next_mode: string | null;
  current_sub_level: string | null;
  next_sub_level: string | null;
  standard_sub_level: string | null;
  max_team_member: number | null;
  max_app: number | null;
  max_dataset: number | null;
  requests_per_minute: number | null;
  chat_history_store_duration: number | null;
  max_dataset_size: number | null;
  website_sync_per_dataset: number | null;
  app_registration_count: number | null;
  audit_log_store_duration: number | null;
  ticket_response_time: number | null;
  custom_domain: number | null;
  max_upload_file_size: number | null;
  max_upload_file_count: number | null;
  can_hide_share_brand_override: number | boolean | null;
  enable_sandbox: number | boolean | null;
  total_points: number | null;
  surplus_points: number | null;
  current_extra_dataset_size: number | null;
  explicit_null_mask: string | number;
};

export type TeamSubscriptionDatabase = {
  team_subscriptions: TeamSubscriptionOceanBaseRow;
};

/**
 * TeamSubscription 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 通过可空哨兵列 `standard_sub_level` 与 `UNIQUE KEY fg_tsub_team_std_level (team_id, standard_sub_level)`
 *   精确模拟 MongoDB `type = 'standard'` 部分唯一索引（非 `standard` 类型置 `NULL` 允许多行并存）；
 * - 通过 `explicit_null_mask` 区分日期、配额及积分字段的显式 `null` 与缺省 `undefined`；
 * - 显式声明 `utf8mb4_bin` 排序并配置全套定时/后台/扣费查询索引（前缀 `fg_`）。
 */
export const TEAM_SUBSCRIPTION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_subscriptions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(32) NOT NULL,
  \`start_time\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`current_mode\` VARCHAR(32) NULL,
  \`next_mode\` VARCHAR(32) NULL,
  \`current_sub_level\` VARCHAR(64) NULL,
  \`next_sub_level\` VARCHAR(64) NULL,
  \`standard_sub_level\` VARCHAR(64) NULL,
  \`max_team_member\` DOUBLE NULL,
  \`max_app\` DOUBLE NULL,
  \`max_dataset\` DOUBLE NULL,
  \`requests_per_minute\` DOUBLE NULL,
  \`chat_history_store_duration\` DOUBLE NULL,
  \`max_dataset_size\` DOUBLE NULL,
  \`website_sync_per_dataset\` DOUBLE NULL,
  \`app_registration_count\` DOUBLE NULL,
  \`audit_log_store_duration\` DOUBLE NULL,
  \`ticket_response_time\` DOUBLE NULL,
  \`custom_domain\` DOUBLE NULL,
  \`max_upload_file_size\` DOUBLE NULL,
  \`max_upload_file_count\` DOUBLE NULL,
  \`can_hide_share_brand_override\` TINYINT(1) NULL,
  \`enable_sandbox\` TINYINT(1) NULL,
  \`total_points\` DOUBLE NULL,
  \`surplus_points\` DOUBLE NULL,
  \`current_extra_dataset_size\` DOUBLE NULL,
  \`explicit_null_mask\` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tsub_team_std_level\` (\`team_id\`, \`standard_sub_level\`),
  KEY \`fg_tsub_team_type_exp\` (\`team_id\`, \`type\`, \`expired_time\`, \`_id\`),
  KEY \`fg_tsub_type_exp_lvl\` (\`type\`, \`expired_time\`, \`current_sub_level\`, \`_id\`),
  KEY \`fg_tsub_exp_lvl\` (\`expired_time\`, \`current_sub_level\`, \`team_id\`),
  KEY \`fg_tsub_start_id\` (\`start_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
