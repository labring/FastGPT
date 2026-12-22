import type { ColumnType } from 'kysely';

export const OpsPerfBucketTableName = 'ops_perf_buckets';
export const OpsPerfBucketUniqueKeyName = 'fg_ops_perf_bkt_uq';

export type OpsPerfBucketRow = {
  _id: string;
  schema_version: number;
  domain: string;
  granularity: string;
  bucket_time: Date;
  expire_at: Date;
  dim_key: ColumnType<Buffer, Buffer, Buffer>;
  dim_search_mode: string | null;
  dim_index_scale: string | null;
  dims: ColumnType<unknown, string | null, string | null>;
  total: ColumnType<unknown, string | null, string | null>;
  stages: ColumnType<unknown, string | null, string | null>;
  metrics: ColumnType<unknown, string | null, string | null>;
};

export type OpsPerfBucketsDatabase = {
  ops_perf_buckets: OpsPerfBucketRow;
};

/**
 * `ops_perf_buckets` 表 OceanBase DDL（数据源 `log`）：
 * - 提取 `dim_search_mode` / `dim_index_scale` 支撑看板过滤；
 * - `dim_key` 使用 `VARBINARY(2048)` 保存原始 UTF-8 字节（覆盖 `VARCHAR(512)` utf8mb4 满字节容量），
 *   确保唯一键 `(domain, granularity, bucket_time, dim_key)`、锁读与过期回收均为 NO-PAD 精确字节比较；
 * - 保留 `fg_ops_perf_bkt_expire` 索引供后续 TTL 定期清理。
 */
export const OPS_PERF_BUCKET_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ops_perf_buckets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`granularity\` VARCHAR(16) NOT NULL,
  \`bucket_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`dim_key\` VARBINARY(2048) NOT NULL,
  \`dim_search_mode\` VARCHAR(32) NULL,
  \`dim_index_scale\` VARCHAR(32) NULL,
  \`dims\` JSON NULL,
  \`total\` JSON NULL,
  \`stages\` JSON NULL,
  \`metrics\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ops_perf_bkt_uq\` (\`domain\`, \`granularity\`, \`bucket_time\`, \`dim_key\`),
  KEY \`fg_ops_perf_bkt_dom_g_bt\` (\`domain\`, \`granularity\`, \`bucket_time\`),
  KEY \`fg_ops_perf_bkt_dom_dims\` (\`domain\`, \`granularity\`, \`dim_search_mode\`, \`dim_index_scale\`, \`bucket_time\`),
  KEY \`fg_ops_perf_bkt_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
