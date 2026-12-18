export const ModelStatusProbeRecordTableName = 'model_status_probe_records';

export type ModelStatusProbeRecordOceanBaseRow = {
  _id: string;
  model_id: string;
  name: string | null;
  model: string;
  provider: string;
  type: string;
  status: string;
  latency_ms: number | null;
  attempts: number | null;
  error: string | null;
  started_at: Date | null;
  request_started_at: Date | null;
  request_ended_at: Date | null;
};

export type ModelStatusProbeRecordDatabase = {
  model_status_probe_records: ModelStatusProbeRecordOceanBaseRow;
};

/**
 * ModelStatusProbeRecord 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * `model_id` 允许非 24-hex 系统模型标识；显式声明 `utf8mb4_bin` 与毫秒精度 `DATETIME(3)`，
 * 托管索引 `fg_model_probe_model_ended` 与 `fg_model_probe_ended_at` 分别支撑按模型查询、内联 TTL 过滤与过期清理。
 */
export const MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`model_status_probe_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`model_id\` VARCHAR(255) NOT NULL,
  \`name\` VARCHAR(255) NULL,
  \`model\` VARCHAR(255) NOT NULL,
  \`provider\` VARCHAR(255) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`latency_ms\` DOUBLE NULL,
  \`attempts\` DOUBLE NULL,
  \`error\` TEXT NULL,
  \`started_at\` DATETIME(3) NULL,
  \`request_started_at\` DATETIME(3) NULL,
  \`request_ended_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_model_probe_model_ended\` (\`model_id\`, \`request_ended_at\`),
  KEY \`fg_model_probe_ended_at\` (\`request_ended_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
