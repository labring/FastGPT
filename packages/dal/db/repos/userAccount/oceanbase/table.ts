export const UserAccountTableName = 'user_external_accounts' as const;

export const USER_ACCOUNT_IDENTITY_INDEX_NAME = 'fg_user_acct_identity_uq' as const;

export type UserAccountOceanBaseRow = {
  _id: string;
  user_id: string;
  type: string;
  external_id: string;
  raw_username: string | null;
  bound_at: Date;
  last_login_at: Date | null;
  update_time: Date;
};

export type UserAccountDatabase = {
  user_external_accounts: UserAccountOceanBaseRow;
};

/**
 * `user_external_accounts` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 强制 `utf8mb4_bin` 保证第三方 `external_id` 大小写敏感精确匹配，索引遵循 `fg_` 命名规范。
 */
export const USER_ACCOUNT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`user_external_accounts\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`external_id\` VARCHAR(255) NOT NULL,
  \`raw_username\` VARCHAR(255) NULL,
  \`bound_at\` DATETIME(3) NOT NULL,
  \`last_login_at\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_user_acct_identity_uq\` (\`type\`, \`external_id\`),
  KEY \`fg_user_acct_user_type_idx\` (\`user_id\`, \`type\`),
  KEY \`fg_user_acct_type_user_idx\` (\`type\`, \`user_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
