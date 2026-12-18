export const EvalItemTableName = 'eval_items';

export type EvalItemOceanBaseRow = {
  _id: string;
  eval_id: string;
  question: string;
  expected_response: string;
  history: string | null;
  global_variables: unknown;
  response: string | null;
  response_time: Date | null;
  status: number | null;
  retry: number | null;
  finish_time: Date | null;
  accuracy: number | null;
  relevance: number | null;
  semantic_accuracy: number | null;
  score: number | null;
  error_message: string | null;
  claim_expired_at: Date | null;
  claim_token: string | null;
};

export type EvalItemDatabase = {
  eval_items: EvalItemOceanBaseRow;
};

/**
 * EvalItem 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 * 大文本列采用 `MEDIUMTEXT` 避免 64KB `TEXT` 截断。
 */
export const EVAL_ITEM_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`eval_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`eval_id\` VARCHAR(24) NOT NULL,
  \`question\` MEDIUMTEXT NOT NULL,
  \`expected_response\` MEDIUMTEXT NOT NULL,
  \`history\` MEDIUMTEXT NULL,
  \`global_variables\` JSON NULL,
  \`response\` MEDIUMTEXT NULL,
  \`response_time\` DATETIME(3) NULL,
  \`status\` INT NULL DEFAULT 0,
  \`retry\` INT NULL DEFAULT 3,
  \`finish_time\` DATETIME(3) NULL,
  \`accuracy\` DOUBLE NULL,
  \`relevance\` DOUBLE NULL,
  \`semantic_accuracy\` DOUBLE NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`claim_expired_at\` DATETIME(3) NULL,
  \`claim_token\` VARCHAR(128) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_eval_items_eval_status_id\` (\`eval_id\`, \`status\`, \`_id\`),
  KEY \`fg_eval_items_eval_id\` (\`eval_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
