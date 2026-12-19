import type { Generated } from 'kysely';

export const TmpDataTableName = 'tmp_datas';

export type TmpDataOceanBaseRow = {
  _id: string;
  data_id: string;
  data_id_len: Generated<number>;
  data: unknown;
  expire_at: Date | null;
};

export type TmpDataDatabase = {
  tmp_datas: TmpDataOceanBaseRow;
};

/**
 * TmpData 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 业务载荷统一存放原生 `JSON` 列，仅将查询/唯一约束/过期清理使用的 `data_id` 与 `expire_at` 提炼为关系列；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名；
 * - 叠加 STORED 字节长度生成列 `data_id_len` 纳入唯一键，消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞，与 MongoDB 1:1 等价。
 */
export const TMP_DATA_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`tmp_datas\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`data_id\` VARCHAR(512) NOT NULL,
  \`data_id_len\` INT UNSIGNED GENERATED ALWAYS AS (LENGTH(\`data_id\`)) STORED NOT NULL,
  \`data\` JSON NULL,
  \`expire_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmp_datas_data_id\` (\`data_id\`, \`data_id_len\`),
  KEY \`fg_tmp_datas_expire_at\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
