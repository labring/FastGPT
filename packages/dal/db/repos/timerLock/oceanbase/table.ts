import type { Generated } from 'kysely';

export const TimerLockTableName = 'system_timer_locks';

export type TimerLockOceanBaseRow = {
  _id: string;
  timer_id: string;
  timer_id_len: Generated<number>;
  expired_time: Date | null;
  owner_token: string | null;
};

export type TimerLockDatabase = {
  system_timer_locks: TimerLockOceanBaseRow;
};

/**
 * TimerLock 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名；
 * - 叠加 STORED 字节长度生成列 `timer_id_len` 纳入唯一键，消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞，与 MongoDB 1:1 等价。
 */
export const TIMER_LOCK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_timer_locks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timer_id\` VARCHAR(512) NOT NULL,
  \`timer_id_len\` INT UNSIGNED GENERATED ALWAYS AS (LENGTH(\`timer_id\`)) STORED NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`owner_token\` VARCHAR(128) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_timer_locks_timer_id\` (\`timer_id\`, \`timer_id_len\`),
  KEY \`fg_timer_locks_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
