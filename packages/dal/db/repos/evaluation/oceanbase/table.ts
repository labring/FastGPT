export const EvaluationTableName = 'evals';

export type EvaluationOceanBaseRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  app_id: string;
  usage_id: string;
  eval_model_id: string | null;
  eval_model: string | null;
  name: string;
  create_time: Date;
  finish_time: Date | null;
  score: number | null;
  error_message: string | null;
  dispatch_pending: number | boolean | null;
  dispatch_digest: string | null;
};

export type EvaluationDatabase = {
  evals: EvaluationOceanBaseRow;
};

/**
 * Evaluation 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const EVALUATION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`evals\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`usage_id\` VARCHAR(24) NOT NULL,
  \`eval_model_id\` VARCHAR(255) NULL,
  \`eval_model\` VARCHAR(255) NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`finish_time\` DATETIME(3) NULL,
  \`score\` DOUBLE NULL,
  \`error_message\` MEDIUMTEXT NULL,
  \`dispatch_pending\` TINYINT(1) NULL,
  \`dispatch_digest\` VARCHAR(255) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_evals_team_create_id\` (\`team_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_tmb_create_id\` (\`team_id\`, \`tmb_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_evals_team_id\` (\`team_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
