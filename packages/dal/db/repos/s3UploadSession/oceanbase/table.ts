import type { ColumnType } from 'kysely';

export const S3UploadSessionTableName = 's3_upload_sessions';

export type S3UploadSessionOceanBaseRow = {
  _id: string;
  token_hash: string;
  bucket_name: string;
  object_key: string;
  max_size: ColumnType<number | string, number, number>;
  upload_policy: ColumnType<unknown, string, string>;
  file_hint: ColumnType<unknown, string | null, string | null>;
  metadata: ColumnType<unknown, string | null, string | null>;
  create_time: Date;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  multipart_upload_id: string | null;
  multipart_part_size: ColumnType<number | string | null, number | null, number | null>;
  multipart_total_size: ColumnType<number | string | null, number | null, number | null>;
  multipart_status: string | null;
  multipart_completion_attempt_id: string | null;
  multipart_completing_at: Date | null;
  multipart_completed_at: Date | null;
  multipart_aborted_at: Date | null;
};

export type S3UploadSessionDatabase = {
  s3_upload_sessions: S3UploadSessionOceanBaseRow;
};

/**
 * S3UploadSession 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式抽离 `multipart_*` 状态与 CAS 租约列支撑无竞态原子抢占，静态配置 `upload_policy` /
 * `file_hint` / `metadata` 存储为原生 `JSON` 列；统一 `utf8mb4_bin` 与 `fg_` 索引命名。
 */
export const S3_UPLOAD_SESSION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`s3_upload_sessions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`token_hash\` VARCHAR(128) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`object_key\` VARCHAR(1024) NOT NULL,
  \`max_size\` BIGINT NOT NULL,
  \`upload_policy\` JSON NOT NULL,
  \`file_hint\` JSON NULL,
  \`metadata\` JSON NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`expires_at\` DATETIME(3) NOT NULL,
  \`used_at\` DATETIME(3) NULL,
  \`revoked_at\` DATETIME(3) NULL,
  \`multipart_upload_id\` VARCHAR(512) NULL,
  \`multipart_part_size\` BIGINT NULL,
  \`multipart_total_size\` BIGINT NULL,
  \`multipart_status\` VARCHAR(32) NULL,
  \`multipart_completion_attempt_id\` VARCHAR(128) NULL,
  \`multipart_completing_at\` DATETIME(3) NULL,
  \`multipart_completed_at\` DATETIME(3) NULL,
  \`multipart_aborted_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_s3_us_token_hash\` (\`token_hash\`),
  KEY \`fg_s3_us_expires_at\` (\`expires_at\`),
  KEY \`fg_s3_us_bucket_obj\` (\`bucket_name\`, \`object_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
