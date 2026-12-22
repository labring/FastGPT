import type { GeneratedAlways } from 'kysely';

export const TmpDataTableName = 'tmp_datas';

export type TmpDataOceanBaseRow = {
  _id: string;
  data_id: Buffer;
  data_id_hash: GeneratedAlways<string>;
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
 * - `data_id` 使用 `MEDIUMBLOB` 承载无界原始 UTF-8 字节（与 `repo.type.ts` 无长度上限契约一致），
 *   消除 `utf8mb4_bin` 默认 `PAD SPACE` 尾空格碰撞、`NO_BACKSLASH_ESCAPES` 反斜杠翻倍及字节截断；
 * - 生成列 `data_id_hash`（SHA-256 HEX）承载唯一约束与等值索引定位，读写删始终叠加原始 `MEDIUMBLOB` 字节复验以防理论哈希碰撞；
 * - 保留 `data_id(191)` 前缀索引以支撑 `deleteByDataIdPrefix` 走范围扫描；
 * - 显式声明 `utf8mb4_bin` 保持区分大小写语义，托管索引以 `fg_` 命名。
 */
export const TMP_DATA_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`tmp_datas\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`data_id\` MEDIUMBLOB NOT NULL,
  \`data_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`data_id\`, 256)) STORED NOT NULL,
  \`data\` JSON NULL,
  \`expire_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmp_datas_data_id\` (\`data_id_hash\`),
  KEY \`fg_tmp_datas_data_id_prefix\` (\`data_id\`(191)),
  KEY \`fg_tmp_datas_expire_at\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
