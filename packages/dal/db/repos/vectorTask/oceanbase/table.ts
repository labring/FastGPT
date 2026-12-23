import type { ColumnType, Selectable } from 'kysely';

export const VectorTaskTableName = 'vector_tasks';

export type VectorTaskOceanBaseRow = {
  _id: string;
  type: string;
  store_key: Buffer;
  team_id: string;
  dataset_id: string;
  collection_id: string;
  expired_time: Date;
  lease_token: Buffer | null;
  write_completed: number | null;
  vector_ids: ColumnType<unknown, string | null, string | null>;
};

export type VectorTaskSelectableRow = Selectable<VectorTaskOceanBaseRow>;

export type VectorTaskDatabase = {
  vector_tasks: VectorTaskOceanBaseRow;
};

/**
 * `vector_tasks` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - `expired_time` 为发布截止时间或后台下一次领取时间（含 `new Date(0)` 立即删除任务），绝不使用 TTL 自动清理；
 * - `store_key`（`VARBINARY(1024)`，覆盖原 `VARCHAR(255)` 的 UTF-8 字节容量）与 `lease_token`（`VARBINARY(24)`）
 *   逐字节精确比对，消除 `PAD SPACE` 尾空格误匹配并免疫 `NO_BACKSLASH_ESCAPES`；
 * - 显式声明 `utf8mb4_bin` 与 `DATETIME(3)`，托管索引统一以 `fg_` 命名（<= 63 ASCII 字节）。
 */
export const VECTOR_TASK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`vector_tasks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(16) NOT NULL,
  \`store_key\` VARBINARY(1024) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  \`lease_token\` VARBINARY(24) NULL,
  \`write_completed\` TINYINT(1) NULL,
  \`vector_ids\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_vt_due\` (\`store_key\`, \`expired_time\`, \`_id\`),
  KEY \`fg_vt_scope_due\` (\`store_key\`, \`team_id\`, \`dataset_id\`, \`collection_id\`, \`type\`, \`expired_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
