import type { Generated } from 'kysely';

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
  sort_priority: Generated<number>;
  retry: number | null;
  finish_time: Date | null;
  accuracy: number | null;
  relevance: number | null;
  semantic_accuracy: number | null;
  score: number | null;
  error_message: string | null;
  claim_expired_at: Date | null;
  claim_token: string | null;
  claim_model_id: string | null;
};

export type EvalItemDatabase = {
  eval_items: EvalItemOceanBaseRow;
};

/**
 * EvalItem 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名；
 * - 大文本列采用 `MEDIUMTEXT` 避免 64KB `TEXT` 截断；
 * - `sort_priority` 生成列固化 Mongo 分页优先级（非空报错 0 / 评估中 1 / 排队 2 / 完成 3 / 其他 4），
 *   配合 `fg_eval_item_eval_sort_id` 避免 `CASE WHEN` 排序破坏索引序读。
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
  \`sort_priority\` TINYINT GENERATED ALWAYS AS (CASE WHEN \`error_message\` IS NOT NULL THEN 0 WHEN \`status\` = 1 THEN 1 WHEN \`status\` = 0 THEN 2 WHEN \`status\` = 2 THEN 3 ELSE 4 END) STORED,
  \`retry\` INT NULL DEFAULT 3,
  \`finish_time\` DATETIME(3) NULL,
  \`accuracy\` DOUBLE NULL,
  \`relevance\` DOUBLE NULL,
  \`semantic_accuracy\` DOUBLE NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`claim_expired_at\` DATETIME(3) NULL,
  \`claim_token\` VARCHAR(128) NULL,
  \`claim_model_id\` MEDIUMTEXT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_eval_item_eval_sort_id\` (\`eval_id\`, \`sort_priority\`, \`_id\`),
  KEY \`fg_eval_items_eval_status_id\` (\`eval_id\`, \`status\`, \`_id\`),
  KEY \`fg_eval_items_eval_id\` (\`eval_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
