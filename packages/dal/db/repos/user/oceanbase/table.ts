import type { ColumnType } from 'kysely';

export const UserTableName = 'users' as const;

export type UserOceanBaseRow = {
  _id: string;
  status: string | null;
  username: string;
  username_hash: ColumnType<string, never, never>;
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
  tags: unknown;
  meta: unknown;
  wecom_license_activated: number | null;
  avatar: string | null;
};

export type UserInsertRow = Omit<UserOceanBaseRow, 'username_hash'>;

export type UserDatabase = {
  users: UserOceanBaseRow;
};

/**
 * `users` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 强制 `utf8mb4_bin` 保证 `username` 与 24-hex `_id` 区分大小写与字典序语义与 MongoDB 1:1 一致；
 * - `username` 对齐共享写契约与 Mongo（无 255 字符上限），使用 `MEDIUMTEXT` 承载长 SSO/OIDC 用户名；
 * - 由 `STORED` 生成列 `username_hash`（SHA-256）承载唯一索引，避免 `PAD SPACE` 尾空格误撞与前缀截断风险；
 * - 提取 `wecom_license_activated` 标量列支撑企微许可证精确筛选；
 * - 按方案 A 两态语义，`status` 与 `contact` 直接存储字符串或 `NULL`，读侧 `NULL` 归约为 `undefined`。
 */
export const USER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`users\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NULL,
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
  \`tags\` JSON NULL,
  \`meta\` JSON NULL,
  \`wecom_license_activated\` TINYINT(1) NULL,
  \`avatar\` VARCHAR(1024) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_users_username\` (\`username_hash\`),
  KEY \`fg_users_status_id\` (\`status\`, \`_id\`),
  KEY \`fg_users_create_time\` (\`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
