export const TeamTableName = 'teams' as const;

export type TeamOceanBaseRow = {
  _id: string;
  name: string | null;
  owner_id: string | null;
  avatar: string | null;
  create_time: Date | null;
  balance: number | string | null;
  last_export_dataset_time: Date | null;
  last_website_sync_time: Date | null;
  openai_account: unknown;
  external_workflow_variables: unknown;
  notification_account: string | null;
  notification_account_is_null: number;
  meta: unknown;
  wecom_corp_id: string | null;
  wecom_corp_id_uk: string;
  wecom_permanent_code: string | null;
  wecom_license_capacity: number | string | null;
  wecom_license_pending_capacity: number | string | null;
  delete_time: Date | null;
};

export type TeamDatabase = {
  teams: TeamOceanBaseRow;
};

/**
 * `teams` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 提取 `wecom_corp_id` 与非空唯一哨兵 `wecom_corp_id_uk`（缺失 `missing:<_id>`、显式 `null` 固定 `null:`、真实值 `val:<sha256>`，免疫 SQL `NULL != NULL` 与 `PAD SPACE` 尾空格误撞）、`wecom_permanent_code`、
 *   `wecom_license_capacity`/`wecom_license_pending_capacity` 与频控时间戳列，保障原子增减与索引查询；
 * - 提取 `notification_account_is_null` 标量标志位，精确保留 `notificationAccount: null` 与字段缺省 `undefined` 的三态契约。
 */
export const TEAM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`teams\` (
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
  KEY \`fg_teams_name\` (\`name\`),
  KEY \`fg_teams_owner_create_id\` (\`owner_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_teams_create_id\` (\`create_time\`, \`_id\`),
  KEY \`fg_teams_delete_time_id\` (\`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
