import type { GeneratedAlways } from 'kysely';

export const ModelStatusProbeRecordTableName = 'model_status_probe_records';

export type ModelStatusProbeRecordOceanBaseRow = {
  _id: string;
  model_id: string;
  model_id_hash: GeneratedAlways<string>;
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
 * - `model_id`/`name`/`model`/`provider`/`error` 对齐无长度上限写契约采用 `MEDIUMTEXT`，避免合法边界值与长错误文本截断；
 * - `model_id_hash` 生成列覆盖完整 `model_id` 摘要，配合 `CAST(model_id AS BINARY)` 精确定位并区分尾空格；
 * - 显式声明 `utf8mb4_bin` 与毫秒精度 `DATETIME(3)`，索引以 `(request_ended_at, _id)` 统一列表、跨片合并与最新状态排序。
 */
export const MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`model_status_probe_records\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`model_id\` MEDIUMTEXT NOT NULL,
  \`model_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`model_id\`, 256)) STORED NOT NULL,
  \`name\` MEDIUMTEXT NULL,
  \`model\` MEDIUMTEXT NOT NULL,
  \`provider\` MEDIUMTEXT NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  \`latency_ms\` DOUBLE NULL,
  \`attempts\` DOUBLE NULL,
  \`error\` MEDIUMTEXT NULL,
  \`started_at\` DATETIME(3) NULL,
  \`request_started_at\` DATETIME(3) NULL,
  \`request_ended_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_model_probe_model_ended\` (\`model_id_hash\`, \`request_ended_at\`, \`_id\`),
  KEY \`fg_model_probe_ended_at\` (\`request_ended_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
