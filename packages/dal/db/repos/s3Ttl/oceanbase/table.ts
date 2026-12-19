import type { ColumnType } from 'kysely';

export const S3TtlTableName = 's3_ttls' as const;

export type S3TtlOceanBaseRow = {
  _id: string;
  bucket_name: string;
  minio_key: string | null;
  keys_json: ColumnType<unknown, string | null, string | null>;
  prefix_key: string | null;
  expired_time: Date;
  multipart_upload_id: string | null;
  multipart_json: ColumnType<unknown, string | null, string | null>;
  deleting: number;
};

export type S3TtlDatabase = {
  s3_ttls: S3TtlOceanBaseRow;
};

/**
 * S3Ttl 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 抽离 `multipart_upload_id` 支撑分片完成/取消精准检索与非分片对象 TTL 隔离，
 * 保留 `fg_s3_ttls_expired_time_id` 复合索引支撑同毫秒 keyset 游标分页；统一 `utf8mb4_bin`。
 */
export const S3_TTL_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`s3_ttls\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`minio_key\` VARCHAR(1024) NULL,
  \`keys_json\` JSON NULL,
  \`prefix_key\` VARCHAR(1024) NULL,
  \`expired_time\` DATETIME(3) NOT NULL,
  \`multipart_upload_id\` VARCHAR(512) NULL,
  \`multipart_json\` JSON NULL,
  \`deleting\` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_s3_ttls_expired_time_id\` (\`expired_time\`, \`_id\`),
  KEY \`fg_s3_ttls_bucket_key\` (\`bucket_name\`, \`minio_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
