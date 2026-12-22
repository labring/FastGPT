export const S3DownloadAliasTableName = 's3_download_aliases';

export type S3DownloadAliasOceanBaseRow = {
  _id: string;
  alias_id: string;
  alias_key: string;
  bucket_name: string;
  object_key: string;
  filename: string | null;
  response_content_type: string | null;
  create_time: Date;
  update_time: Date;
  last_issued_at: Date;
  purge_at: Date;
  disabled_at: Date | null;
};

export type S3DownloadAliasDatabase = {
  s3_download_aliases: S3DownloadAliasOceanBaseRow;
};

/**
 * S3DownloadAlias 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，
 * 托管索引以 `fg_` 命名，唯一键列均声明 `NOT NULL` 规避 SQL `NULL != NULL` 漏洞。
 */
export const S3_DOWNLOAD_ALIAS_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`s3_download_aliases\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`alias_id\` VARCHAR(128) NOT NULL,
  \`alias_key\` VARCHAR(128) NOT NULL,
  \`bucket_name\` VARCHAR(128) NOT NULL,
  \`object_key\` VARCHAR(1024) NOT NULL,
  \`filename\` VARCHAR(1024) NULL,
  \`response_content_type\` VARCHAR(255) NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  \`last_issued_at\` DATETIME(3) NOT NULL,
  \`purge_at\` DATETIME(3) NOT NULL,
  \`disabled_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_s3_da_alias_id\` (\`alias_id\`),
  UNIQUE KEY \`fg_s3_da_alias_key\` (\`alias_key\`),
  KEY \`fg_s3_da_purge_at\` (\`purge_at\`),
  KEY \`fg_s3_da_bucket_obj\` (\`bucket_name\`, \`object_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
