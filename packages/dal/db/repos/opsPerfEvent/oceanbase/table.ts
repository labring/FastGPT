import type { ColumnType } from 'kysely';

export const OpsPerfEventTableName = 'ops_perf_events';
export const OpsPerfEventResourceTableName = 'ops_perf_event_resources';

export type OpsPerfEventRow = {
  _id: string;
  schema_version: number;
  domain: string;
  create_time: Date;
  expire_at: Date;
  reason: string;
  status: string;
  error_code: string | null;
  team_id: string | null;
  resource_ids: ColumnType<unknown, string | null, string | null>;
  total_ms: number;
  dim_search_mode: string | null;
  dim_index_scale: string | null;
  dims: ColumnType<unknown, string | null, string | null>;
  stages: ColumnType<unknown, string | null, string | null>;
  detail: ColumnType<unknown, string | null, string | null>;
};

export type OpsPerfEventResourceRow = {
  _id: string;
  event_id: string;
  domain: string;
  create_time: Date;
  expire_at: Date;
  resource_id: ColumnType<Buffer, Buffer, Buffer>;
};

export type OpsPerfEventsDatabase = {
  ops_perf_events: OpsPerfEventRow;
  ops_perf_event_resources: OpsPerfEventResourceRow;
};

/**
 * `ops_perf_events` 主表 OceanBase DDL（数据源 `log`）：
 * - 提取 `dim_search_mode` / `dim_index_scale` 支撑按检索模式/索引规模分面排查；
 * - 复合索引 `(domain, create_time, _id)` 与 `(domain, reason, create_time, _id)` 对齐同毫秒稳定翻页。
 */
export const OPS_PERF_EVENT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ops_perf_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`reason\` VARCHAR(32) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`error_code\` VARCHAR(64) NULL,
  \`team_id\` VARCHAR(24) NULL,
  \`resource_ids\` JSON NULL,
  \`total_ms\` DOUBLE NOT NULL,
  \`dim_search_mode\` VARCHAR(32) NULL,
  \`dim_index_scale\` VARCHAR(32) NULL,
  \`dims\` JSON NULL,
  \`stages\` JSON NULL,
  \`detail\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ops_perf_evt_dom_ct_id\` (\`domain\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_dom_rsn_ct_id\` (\`domain\`, \`reason\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_dom_team_ct\` (\`domain\`, \`team_id\`, \`create_time\`),
  KEY \`fg_ops_perf_evt_dom_dims_ct\` (\`domain\`, \`dim_search_mode\`, \`dim_index_scale\`, \`create_time\`, \`_id\`),
  KEY \`fg_ops_perf_evt_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `ops_perf_event_resources` ER 子表 OceanBase DDL（数据源 `log`，按 4-Signal 原则拆出 `resourceIds` 多值数组）：
 * - `resource_id` 使用 `VARBINARY(512)` 保存原始 UTF-8 字节（覆盖 `VARCHAR(128)` utf8mb4 满字节容量），
 *   避免 `utf8mb4_bin` `PAD SPACE` 导致 `['ds1', 'ds1 ']` 唯一键 `1062` 冲突及查询语义漂移，同时规避反斜杠转义失真；
 * - 替代 Mongo multikey 索引 `{ domain: 1, resourceIds: 1, createTime: -1, _id: -1 }`，支撑 `EXISTS` 零重复行数检索；
 * - 独立冗余 `expire_at` 及其索引 `fg_ops_perf_evt_res_expire`，确保父子表按同 TTL 策略清理。
 */
export const OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ops_perf_event_resources\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`event_id\` VARCHAR(24) NOT NULL,
  \`domain\` VARCHAR(64) NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`resource_id\` VARBINARY(512) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ops_perf_evt_res_uq\` (\`event_id\`, \`resource_id\`),
  KEY \`fg_ops_perf_evt_res_lookup\` (\`domain\`, \`resource_id\`, \`create_time\`, \`event_id\`),
  KEY \`fg_ops_perf_evt_res_expire\` (\`expire_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
