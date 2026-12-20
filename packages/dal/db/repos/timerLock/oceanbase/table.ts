export const TimerLockTableName = 'system_timer_locks';

export type TimerLockOceanBaseRow = {
  _id: string;
  timer_id: Buffer;
  expired_time: Date | null;
  owner_token: Buffer | null;
};

export type TimerLockDatabase = {
  system_timer_locks: TimerLockOceanBaseRow;
};

/**
 * TimerLock 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `timer_id` 与 `owner_token` 使用 `VARBINARY` 承载精确字节语义，
 *   一次性消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞与 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍，与 MongoDB 1:1 等价；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名。
 */
export const TIMER_LOCK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_timer_locks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timer_id\` VARBINARY(2048) NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`owner_token\` VARBINARY(512) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_timer_locks_timer_id\` (\`timer_id\`),
  KEY \`fg_timer_locks_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
