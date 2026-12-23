export const SystemMigrationFailedRecordTableName = 'system_migration_failed_records';

export type SystemMigrationFailedRecordOceanBaseRow = {
  _id: string;
  migration_id: Buffer | string;
  run_id: string;
  stage_key: Buffer | string;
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
 * 主键 `_id` 存 24 位小写 Hex `EntityId`；`migration_id` / `stage_key` 采用 `VARBINARY(764)`
 * 保存未 trim 的精确字节（覆盖原 `VARCHAR(191)` utf8mb4 满字节容量），在过滤与 `GROUP BY` 聚合层
 * 按字节区分尾随空格并免疫 `NO_BACKSLASH_ESCAPES`；复合索引 `fg_sys_mig_failed_mig_stage`
 * 同时覆盖按任务/阶段查询、分组聚合计数与 `_id` 升序快照还原。
 */
export const SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_migration_failed_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`migration_id\` VARBINARY(764) NOT NULL,
  \`run_id\` VARCHAR(128) NOT NULL,
  \`stage_key\` VARBINARY(764) NOT NULL,
  \`data\` JSON NOT NULL,
  \`reason\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sys_mig_failed_mig_stage\` (\`migration_id\`, \`stage_key\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
