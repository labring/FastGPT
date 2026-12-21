import type { GeneratedAlways } from 'kysely';

export const TimerLockTableName = 'system_timer_locks';

export type TimerLockOceanBaseRow = {
  _id: string;
  timer_id: Buffer;
  timer_id_hash: GeneratedAlways<string>;
  timer_id_rev: GeneratedAlways<Buffer>;
  expired_time: Date | null;
  owner_token: Buffer | null;
};

export type TimerLockDatabase = {
  system_timer_locks: TimerLockOceanBaseRow;
};

/**
 * TimerLock 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `timer_id` 与未索引列 `owner_token` 使用 `MEDIUMBLOB` 承载无界原始 UTF-8 字节（与 `repo.type.ts` 无长度上限契约一致），
 *   消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞、`NO_BACKSLASH_ESCAPES` 反斜杠翻倍及字节截断；
 * - 生成列 `timer_id_hash`（SHA-256 HEX）承载唯一约束与等值索引定位，读写删始终叠加原始 `MEDIUMBLOB` 字节复验以防理论哈希碰撞；
 * - 生成列 `timer_id_rev`（反转末 191B）承载 `deleteByTimerIdSuffix` 范围索引定位，避免退化为全表扫描；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名。
 */
export const TIMER_LOCK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_timer_locks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timer_id\` MEDIUMBLOB NOT NULL,
  \`timer_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`timer_id\`, 256)) STORED NOT NULL,
  \`timer_id_rev\` VARBINARY(191) GENERATED ALWAYS AS (REVERSE(RIGHT(\`timer_id\`, 191))) STORED NOT NULL,
  \`expired_time\` DATETIME(3) NULL,
  \`owner_token\` MEDIUMBLOB NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_timer_locks_timer_id\` (\`timer_id_hash\`),
  KEY \`fg_timer_locks_timer_id_rev\` (\`timer_id_rev\`),
  KEY \`fg_timer_locks_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
