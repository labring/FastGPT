import type { ColumnType } from 'kysely';

export const OpsEventTableName = 'ops_events' as const;

export type OpsEventRow = {
  _id: string;
  schema_version: number;
  domain: string;
  created_at: Date;
  expire_at: Date;
  level: string;
  operation: string;
  category: string;
  resource_type: string | null;
  resource_id: string | null;
  source_type: string | null;
  source_id: string | null;
  team_id: string | null;
  user_id: string | null;
  message: string;
  trace_id: string | null;
  detail: ColumnType<unknown, string | null, string | null>;
};

export type OpsEventsDatabase = {
  ops_events: OpsEventRow;
};

/**
 * `ops_events` 表 OceanBase DDL（数据源 `log`）：
 * - 对齐 Mongo 侧按业务域时间倒序、单资源近期历史与错误分类筛选的 3 条复合索引；
 * - 保留 `fg_ops_evt_expire` 索引供后续 TTL 定期清理。
 */
export const OPS_EVENT_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`ops_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`schema_version\` INT NOT NULL DEFAULT 1,
  \`domain\` VARCHAR(64) NOT NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  \`expire_at\` DATETIME(3) NOT NULL,
  \`level\` VARCHAR(32) NOT NULL,
  \`operation\` VARCHAR(64) NOT NULL,
  \`category\` VARCHAR(64) NOT NULL,
  \`resource_type\` VARCHAR(64) NULL,
  \`resource_id\` VARCHAR(255) NULL,
  \`source_type\` VARCHAR(64) NULL,
  \`source_id\` VARCHAR(255) NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`user_id\` VARCHAR(128) NULL,
  \`message\` MEDIUMTEXT NOT NULL,
  \`trace_id\` VARCHAR(128) NULL,
  \`detail\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ops_evt_expire\` (\`expire_at\`),
  KEY \`fg_ops_evt_dom_ct_id\` (\`domain\`, \`created_at\`, \`_id\`),
  KEY \`fg_ops_evt_dom_res_ct_id\` (\`domain\`, \`resource_id\`, \`created_at\`, \`_id\`),
  KEY \`fg_ops_evt_dom_cat_ct_id\` (\`domain\`, \`category\`, \`created_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
