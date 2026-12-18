export const TimerLockTableName = 'system_timer_locks';

export type TimerLockOceanBaseRow = {
  _id: string;
  timer_id: string;
  expired_time: Date | null;
  owner_token: string | null;
};

export type TimerLockDatabase = {
  system_timer_locks: TimerLockOceanBaseRow;
};

/**
 * TimerLock 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const TIMER_LOCK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_timer_locks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timer_id\` VARCHAR(512) NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`owner_token\` VARCHAR(128) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_timer_locks_timer_id\` (\`timer_id\`),
  KEY \`fg_timer_locks_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
