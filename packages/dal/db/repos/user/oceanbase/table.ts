export const UserTableName = 'users' as const;

export type UserOceanBaseRow = {
  _id: string;
  status: string | null;
  status_is_null: number;
  username: string;
  password: string | null;
  password_update_time: Date | null;
  create_time: Date | null;
  openai_account: unknown;
  timezone: string | null;
  language: string | null;
  last_login_tmb_id: string | null;
  fastgpt_sem: unknown;
  phone_prefix: number | null;
  contact: string | null;
  contact_is_null: number;
  tags: unknown;
  meta: unknown;
  wecom_license_activated: number | null;
  avatar: string | null;
};

export type UserDatabase = {
  users: UserOceanBaseRow;
};

/**
 * `users` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 强制 `utf8mb4_bin` 保证 `username` 与 24-hex `_id` 区分大小写与字典序语义与 MongoDB 1:1 一致；
 * - 提取 `wecom_license_activated`、`status_is_null` 与 `contact_is_null` 标量列，分别支撑企微许可证精确筛选以及 `status`/`contact` 三态（缺失/`null`/字符串）无损还原。
 */
export const USER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`users\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NULL,
  \`status_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`username\` VARCHAR(255) NOT NULL,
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
  UNIQUE KEY \`fg_users_username\` (\`username\`),
  KEY \`fg_users_status_id\` (\`status\`, \`_id\`),
  KEY \`fg_users_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
