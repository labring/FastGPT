import type { Generated } from 'kysely';

export const SandboxInstanceTableName = 'agent_sandbox_instances_v3';

export type SandboxInstanceOceanBaseRow = {
  _id: string;
  provider: string;
  instance_id: string | null;
  sandbox_id: string;
  source_type: string;
  source_id: string;
  user_id: string;
  user_id_hash: Generated<string>;
  status: string;
  last_active_at: Date;
  created_at: Date | null;
  limit_json: unknown;
  storage_json: unknown;
  workspace_claim_name: string | null;
  has_extra_volume_claims: Generated<number>;
  team_id: string | null;
  image: unknown;
  version_id: string | null;
  operation_id: string | null;
  operation_type: string | null;
  operation_phase: string | null;
  operation_previous_status: string | null;
  operation_started_at: Date | null;
  operation_heartbeat_at: Date | null;
  operation_failed_at: Date | null;
  operation_retry_after: Date | null;
  operation_error: string | null;
};

export type SandboxInstanceDatabase = {
  agent_sandbox_instances_v3: SandboxInstanceOceanBaseRow;
};

/**
 * SandboxInstance 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持区分大小写等值语义，托管索引以 `fg_` 命名（<= 63 ASCII 字节）；
 * - `user_id` 放宽至 `VARCHAR(1024)` 对齐会话 API `customUid` 上限，配合定长 `user_id_hash` 生成列
 *   （SHA-256 64 字符）承载组合唯一键 `fg_sb_v3_source_unique` 以满足键长上限并避免截断；
 * - 状态机过渡态四信号按标量 `operation_*` 列展平，支持单条原子 CAS 与超时/心跳扫描；
 * - `workspace_claim_name` 冗余标量列配合 `has_extra_volume_claims` 生成列与 `storage_json`，
 *   将常规单卷点查（`fg_sb_v3_ws_claim`）与异构/多卷回退扫（`fg_sb_v3_extra_claims`）拆分索引化，
 *   保持多卷与单对象历史存储形态 1:1 等价匹配。
 */
export const SANDBOX_INSTANCE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`agent_sandbox_instances_v3\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`provider\` VARCHAR(64) NOT NULL DEFAULT 'opensandbox',
  \`instance_id\` VARCHAR(255) NULL,
  \`sandbox_id\` VARCHAR(191) NOT NULL,
  \`source_type\` VARCHAR(64) NOT NULL,
  \`source_id\` VARCHAR(191) NOT NULL,
  \`user_id\` VARCHAR(1024) NOT NULL,
  \`user_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`user_id\`, 256)) STORED NOT NULL,
  \`status\` VARCHAR(64) NOT NULL,
  \`last_active_at\` DATETIME(3) NOT NULL,
  \`created_at\` DATETIME(3) NULL,
  \`limit_json\` JSON NULL,
  \`storage_json\` JSON NULL,
  \`workspace_claim_name\` VARCHAR(255) NULL,
  \`has_extra_volume_claims\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`storage_json\` IS NULL THEN 0 WHEN JSON_TYPE(\`storage_json\`) = 'OBJECT' AND (JSON_EXTRACT(\`storage_json\`, '$.volumes') IS NULL OR JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'NULL' OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'ARRAY' AND JSON_LENGTH(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 0) OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 'ARRAY' AND JSON_LENGTH(JSON_EXTRACT(\`storage_json\`, '$.volumes')) = 1 AND JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0]')) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].name')) = 'STRING' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].name')) AS BINARY) = CAST('workspace' AS BINARY) AND (JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName') IS NULL OR JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) = 'NULL' OR (JSON_TYPE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) = 'STRING' AND (CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) AS BINARY) = CAST('' AS BINARY) OR CAST(JSON_UNQUOTE(JSON_EXTRACT(\`storage_json\`, '$.volumes[0].claimName')) AS BINARY) = CAST(\`workspace_claim_name\` AS BINARY)))))) THEN 0 ELSE 1 END) STORED NOT NULL,
  \`team_id\` VARCHAR(128) NULL,
  \`image\` JSON NULL,
  \`version_id\` VARCHAR(128) NULL,
  \`operation_id\` VARCHAR(128) NULL,
  \`operation_type\` VARCHAR(64) NULL,
  \`operation_phase\` VARCHAR(128) NULL,
  \`operation_previous_status\` VARCHAR(64) NULL,
  \`operation_started_at\` DATETIME(3) NULL,
  \`operation_heartbeat_at\` DATETIME(3) NULL,
  \`operation_failed_at\` DATETIME(3) NULL,
  \`operation_retry_after\` DATETIME(3) NULL,
  \`operation_error\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sb_v3_provider_sandbox\` (\`provider\`, \`sandbox_id\`),
  UNIQUE KEY \`fg_sb_v3_source_unique\` (\`source_type\`, \`source_id\`, \`user_id_hash\`),
  KEY \`fg_sb_v3_team_status\` (\`team_id\`, \`status\`),
  KEY \`fg_sb_v3_status_active\` (\`status\`, \`last_active_at\`),
  KEY \`fg_sb_v3_status_op_hb\` (\`status\`, \`operation_heartbeat_at\`),
  KEY \`fg_sb_v3_ws_claim\` (\`workspace_claim_name\`),
  KEY \`fg_sb_v3_extra_claims\` (\`has_extra_volume_claims\`),
  KEY \`fg_sb_v3_last_active\` (\`last_active_at\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
