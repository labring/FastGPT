export const AppRecordTableName = 'app_records';

export type AppRecordOceanBaseRow = {
  _id: string;
  tmb_id: string;
  team_id: string;
  app_id: string;
  last_used_time: Date | null;
};

export type AppRecordDatabase = {
  app_records: AppRecordOceanBaseRow;
};

/**
 * AppRecord 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const APP_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`last_used_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_records_tmb_last\` (\`tmb_id\`, \`last_used_time\`, \`_id\`),
  UNIQUE KEY \`fg_app_records_tmb_app\` (\`tmb_id\`, \`app_id\`),
  KEY \`fg_app_records_team_app\` (\`team_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
