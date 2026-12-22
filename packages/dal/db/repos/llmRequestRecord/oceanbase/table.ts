import type { ColumnType } from 'kysely';

export const LLMRequestRecordTableName = 'llm_request_records';
export const LLMRequestRecordTeamRequestUniqueKeyName = 'fg_llm_req_team_req';
export const LLMRequestRecordExpiredTimeIndexName = 'fg_llm_req_expired_time';

export type LLMRequestRecordRow = {
  _id: string;
  team_id: string;
  request_id: ColumnType<Buffer, Buffer, Buffer>;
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
 * - `request_id` 使用 `VARBINARY(2048)` 保存原始 UTF-8 字节（覆盖 `VARCHAR(512)` utf8mb4 满字节容量），
 *   确保团队内唯一键、单查、`IN` 批查、排序与过期回收均为 NO-PAD 精确字节比较，避免 PAD SPACE 尾空格碰撞与反斜杠模式转义问题；
 * - 保留 `fg_llm_req_expired_time` 索引支撑 WP 2.3 动态 `retentionHours` 定期清理与过期行读取过滤。
 */
export const LLM_REQUEST_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`llm_request_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`request_id\` VARBINARY(2048) NOT NULL,
  \`body\` JSON NOT NULL,
  \`response\` JSON NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`expired_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_llm_req_team_req\` (\`team_id\`, \`request_id\`),
  KEY \`fg_llm_req_expired_time\` (\`expired_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
