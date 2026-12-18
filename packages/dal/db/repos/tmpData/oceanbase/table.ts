export const TmpDataTableName = 'tmp_datas';

export type TmpDataOceanBaseRow = {
  _id: string;
  data_id: string;
  team_id: string | null;
  tmb_id: string | null;
  data: unknown;
  expire_at: Date | null;
};

export type TmpDataDatabase = {
  tmp_datas: TmpDataOceanBaseRow;
};

/**
 * TmpData 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 提取可选标量列 `team_id` / `tmb_id` 承载团队级索引检索与清理，避免回扫全表 JSON；
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const TMP_DATA_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`tmp_datas\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`data_id\` VARCHAR(512) NOT NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`tmb_id\` VARCHAR(128) NULL,
  \`data\` JSON NULL,
  \`expire_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmp_datas_data_id\` (\`data_id\`),
  KEY \`fg_tmp_datas_expire_at\` (\`expire_at\`),
  KEY \`fg_tmp_datas_team_id\` (\`team_id\`),
  KEY \`fg_tmp_datas_tmb_id\` (\`tmb_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
