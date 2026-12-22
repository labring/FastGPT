export const SystemMigrationStateTableName = 'system_migration_states';

export type SystemMigrationStateOceanBaseRow = {
  _id: Buffer | string;
  status: string;
  run_id: string | null;
  heartbeat_at: Date | null;
  lease_expire_at: Date | null;
  checkpoint: unknown;
  progress: unknown;
  result: unknown;
  last_error: unknown;
  started_at: Date | null;
  last_started_at: Date | null;
  completed_at: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
};

export type SystemMigrationStateDatabase = {
  system_migration_states: SystemMigrationStateOceanBaseRow;
};

/**
 * SystemMigrationState 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 主键 `_id` 为静态迁移任务标识字符串（非 24-hex EntityId），采用 `VARBINARY(764)`
 * 保存 UTF-8 原始字节（覆盖原 `VARCHAR(191)` utf8mb4 满字节容量），按字节精确区分尾随空格并免疫
 * `NO_BACKSLASH_ESCAPES` 反斜杠翻倍；所有时间列统一采用毫秒精度 `DATETIME(3)`。
 */
export const SYSTEM_MIGRATION_STATE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_migration_states\` (
  \`_id\` VARBINARY(764) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`run_id\` VARCHAR(128) NULL,
  \`heartbeat_at\` DATETIME(3) NULL,
  \`lease_expire_at\` DATETIME(3) NULL,
  \`checkpoint\` JSON NULL,
  \`progress\` JSON NULL,
  \`result\` JSON NULL,
  \`last_error\` JSON NULL,
  \`started_at\` DATETIME(3) NULL,
  \`last_started_at\` DATETIME(3) NULL,
  \`completed_at\` DATETIME(3) NULL,
  \`created_at\` DATETIME(3) NULL,
  \`updated_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
