import type { ColumnType } from 'kysely';

export const UserAccountTableName = 'user_external_accounts' as const;

export const USER_ACCOUNT_IDENTITY_INDEX_NAME = 'fg_user_acct_identity_uq' as const;

export type UserAccountOceanBaseRow = {
  _id: string;
  user_id: string;
  type: string;
  external_id: string;
  external_id_hash: ColumnType<string, never, never>;
  raw_username: string | null;
  bound_at: Date;
  last_login_at: Date | null;
  update_time: Date;
};

export type UserAccountInsertRow = Omit<UserAccountOceanBaseRow, 'external_id_hash'>;

export type UserAccountDatabase = {
  user_external_accounts: UserAccountOceanBaseRow;
};

/**
 * `user_external_accounts` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 强制 `utf8mb4_bin` 保证第三方 `external_id` 大小写敏感精确匹配，索引遵循 `fg_` 命名规范；
 * - `external_id` 与 `raw_username` 对齐共享写契约与 Mongo（无 255 字符上限），使用 `MEDIUMTEXT` 承载 16MB 内任意长度 SSO/OIDC 标识；
 * - 由 `STORED` 生成列 `external_id_hash`（SHA-256）承载唯一索引，避免 `PAD SPACE` 尾空格误撞与前缀截断风险。
 */
export const USER_ACCOUNT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`user_external_accounts\` (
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
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
