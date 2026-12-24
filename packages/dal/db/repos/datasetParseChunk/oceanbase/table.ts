import type { ColumnType, GeneratedAlways } from 'kysely';

export const DatasetParseChunkTableName = 'dataset_parse_chunks';

export type DatasetParseChunkDatabase = {
  dataset_parse_chunks: {
    _id: string;
    team_id: string;
    tmb_id: string;
    dataset_id: string;
    collection_id: string;
    parse_run_id: string;
    parse_run_hash: GeneratedAlways<string>;
    training_run_id: string | null;
    target: string;
    seq: number;
    q: string;
    a: string | null;
    image_id: string | null;
    metadata: ColumnType<unknown, string | null, string | null>;
    chunk_index: number;
    draft_indexes: ColumnType<unknown, string | null, string | null>;
    index_status: string | null;
    synonym_version: number | null;
    training_index_size: number | null;
    created_at: Date;
  };
};

/** 批次标识无长度上限，索引用摘要定位，查询再逐字节复验。已提交批次不可按 TTL 直接删除。 */
export const DATASET_PARSE_CHUNK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_parse_chunks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`collection_id\` VARCHAR(24) NOT NULL,
  \`parse_run_id\` MEDIUMTEXT NOT NULL,
  \`parse_run_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`parse_run_id\`, 256)) STORED NOT NULL,
  \`training_run_id\` MEDIUMTEXT NULL,
  \`target\` VARCHAR(16) NOT NULL,
  \`seq\` DOUBLE NOT NULL,
  \`q\` MEDIUMTEXT NOT NULL,
  \`a\` MEDIUMTEXT NULL,
  \`image_id\` MEDIUMTEXT NULL,
  \`metadata\` JSON NULL,
  \`chunk_index\` DOUBLE NOT NULL,
  \`draft_indexes\` JSON NULL,
  \`index_status\` VARCHAR(64) NULL,
  \`synonym_version\` DOUBLE NULL,
  \`training_index_size\` DOUBLE NULL,
  \`created_at\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_dpc_scope_run_seq\` (\`team_id\`, \`dataset_id\`, \`collection_id\`, \`parse_run_hash\`, \`seq\`, \`_id\`),
  KEY \`fg_dpc_created_at\` (\`created_at\`, \`_id\`),
  KEY \`fg_dpc_dataset_collection\` (\`dataset_id\`, \`collection_id\`, \`_id\`),
  KEY \`fg_dpc_collection\` (\`collection_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
