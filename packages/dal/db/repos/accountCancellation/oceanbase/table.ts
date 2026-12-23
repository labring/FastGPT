import type { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/type';

export const AccountCancellationTableName = 'account_cancellation';

export type AccountCancellationOceanBaseRow = {
  _id: string;
  user_id: string;
  status: AccountCancellationStatus;
  requested_at: Date;
  notification_status: number;
};

export type AccountCancellationDatabase = {
  account_cancellation: AccountCancellationOceanBaseRow;
};

/**
 * AccountCancellation 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const ACCOUNT_CANCELLATION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`account_cancellation\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`requested_at\` DATETIME(3) NOT NULL,
  \`notification_status\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ac_user_id\` (\`user_id\`),
  KEY \`fg_ac_status_req\` (\`status\`, \`requested_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
