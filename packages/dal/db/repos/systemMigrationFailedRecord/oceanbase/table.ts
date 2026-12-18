export const SystemMigrationFailedRecordTableName = 'system_migration_failed_records';

export type SystemMigrationFailedRecordOceanBaseRow = {
  _id: string;
  migration_id: string;
  run_id: string;
  stage_key: string;
  data: unknown;
  reason: unknown;
  created_at: Date | null;
};

export type SystemMigrationFailedRecordDatabase = {
  system_migration_failed_records: SystemMigrationFailedRecordOceanBaseRow;
};

/**
 * SystemMigrationFailedRecord 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 主键 `_id` 存 24 位小写 Hex `EntityId`；`migration_id` / `stage_key` 对齐迁移状态标识宽度，
 * 复合索引 `fg_sys_mig_failed_mig_stage` 同时覆盖按任务/阶段查询、分组聚合计数与 `_id` 升序快照还原。
 */
export const SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_migration_failed_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`migration_id\` VARCHAR(191) NOT NULL,
  \`run_id\` VARCHAR(128) NOT NULL,
  \`stage_key\` VARCHAR(191) NOT NULL,
  \`data\` JSON NOT NULL,
  \`reason\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sys_mig_failed_mig_stage\` (\`migration_id\`, \`stage_key\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
