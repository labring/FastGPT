import type { ColumnType } from 'kysely';

export const LLMRequestRecordTableName = 'llm_request_records';
export const LLMRequestRecordTeamRequestUniqueKeyName = 'fg_llm_req_team_req';
export const LLMRequestRecordExpiredTimeIndexName = 'fg_llm_req_expired_time';

export type LLMRequestRecordRow = {
  _id: string;
  team_id: string;
  request_id: string;
  body: ColumnType<unknown, string, string>;
  response: ColumnType<unknown, string, string>;
  created_at: ColumnType<Date | null, Date | null, Date | null>;
  expired_time: ColumnType<Date | null, Date | null, Date | null>;
};

export type LLMRequestRecordsDatabase = {
  llm_request_records: LLMRequestRecordRow;
};

/**
 * `llm_request_records` 表 OceanBase DDL（数据源 `log`）：
 * - 保留 `fg_llm_req_expired_time` 索引支撑 WP 2.3 动态 `retentionHours` 定期清理与过期行读取过滤。
 */
export const LLM_REQUEST_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`llm_request_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`request_id\` VARCHAR(512) NOT NULL,
  \`body\` JSON NOT NULL,
  \`response\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_llm_req_team_req\` (\`team_id\`, \`request_id\`),
  KEY \`fg_llm_req_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
