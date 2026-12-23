import type { ColumnType, Generated, Selectable } from 'kysely';

export const DatasetTableName = 'datasets';
export const DatasetAncestorTableName = 'dataset_ancestors';

export type DatasetOceanBaseRow = {
  _id: string;
  parent_id: string | null;
  ancestor_ids_json: ColumnType<unknown, string | null, string | null>;
  user_id: string | null;
  team_id: string;
  tmb_id: string;
  type: string;
  avatar: string | null;
  name: string;
  intro: string | null;
  create_time: Date | null;
  update_time: Date | null;
  vector_model: string | null;
  vector_model_id: string | null;
  vector_model_id_lower: Generated<Buffer | null>;
  agent_model: string | null;
  agent_model_id: string | null;
  agent_model_id_lower: Generated<Buffer | null>;
  vlm_model: string | null;
  vlm_model_id: string | null;
  vlm_model_id_lower: Generated<Buffer | null>;
  model_issues_json: ColumnType<unknown, string | null, string | null>;
  has_model_issues: Generated<number>;
  website_config_json: ColumnType<unknown, string | null, string | null>;
  website_rebuild_pending: number | null;
  chunk_settings_json: ColumnType<unknown, string | null, string | null>;
  sangfor_file_parse_config_json: ColumnType<unknown, string | null, string | null>;
  inherit_permission: number | null;
  collection_permission_enabled: number | null;
  collection_permission_task_enable: number | null;
  collection_permission_task_run_id: Buffer | null;
  collection_permission_task_step: number | string | null;
  collection_permission_task_json: ColumnType<unknown, string | null, string | null>;
  collection_permission_task_updated_at: Date | null;
  collection_permission_version: number;
  rebuild_task_json: ColumnType<unknown, string | null, string | null>;
  rebuild_task_run_id: Buffer | null;
  rebuild_task_step: number | string | null;
  rebuild_task_updated_at: Date | null;
  sync_scope_version: number;
  vector_data_json: ColumnType<unknown, string | null, string | null>;
  api_dataset_server_json: ColumnType<unknown, string | null, string | null>;
  external_dataset_config_json: ColumnType<unknown, string | null, string | null>;
  external_plugin_id_hash: string | null;
  delete_time: Date | null;
  is_deleted: Generated<number>;
  auto_sync: number | null;
  next_sync_at: Date | null;
  sync_all: number | null;
  external_read_url: string | null;
  default_permission: number | null;
  api_server_json: ColumnType<unknown, string | null, string | null>;
  feishu_server_json: ColumnType<unknown, string | null, string | null>;
  yuque_server_json: ColumnType<unknown, string | null, string | null>;
  dingtalk_server_json: ColumnType<unknown, string | null, string | null>;
};

export type DatasetSelectableRow = Selectable<DatasetOceanBaseRow>;

export type DatasetAncestorOceanBaseRow = {
  team_id: string;
  dataset_id: string;
  ancestor_id: string;
  seq: number;
};

export type DatasetDatabase = {
  datasets: DatasetOceanBaseRow;
  dataset_ancestors: DatasetAncestorOceanBaseRow;
};

/**
 * `datasets` 主表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值比较与 24-hex 字典序；
 * - 无长度上限文本字段统一采用 `MEDIUMTEXT`，时间列统一采用毫秒精度 `DATETIME(3)`；
 * - 通过 `vector/agent/vlm_model_id_lower`、`has_model_issues`、`is_deleted` 生成列
 *   1:1 复刻大小写不敏感模型引用筛选与 Mongo 部分索引过滤能力；
 * - 权限切换与索引重建任务以标量条件列（runId LONGBLOB / step BIGINT）配合 JSON 载荷保存，避免截断与 CAS 失配；
 * - `ancestor_ids_json` 完整区分非文件夹 `NULL` 与根目录 `[]`，跨祖先反查走 `dataset_ancestors` ER 子表。
 */
export const DATASET_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`datasets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(24) NULL,
  \`ancestor_ids_json\` JSON NULL,
  \`user_id\` VARCHAR(24) NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(32) NOT NULL DEFAULT 'dataset',
  \`avatar\` MEDIUMTEXT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`intro\` MEDIUMTEXT NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`vector_model\` VARCHAR(255) NULL,
  \`vector_model_id\` VARCHAR(512) NULL,
  \`vector_model_id_lower\` VARBINARY(2048) GENERATED ALWAYS AS (CAST(LOWER(\`vector_model_id\`) AS BINARY)) STORED,
  \`agent_model\` VARCHAR(255) NULL,
  \`agent_model_id\` VARCHAR(512) NULL,
  \`agent_model_id_lower\` VARBINARY(2048) GENERATED ALWAYS AS (CAST(LOWER(\`agent_model_id\`) AS BINARY)) STORED,
  \`vlm_model\` VARCHAR(255) NULL,
  \`vlm_model_id\` VARCHAR(512) NULL,
  \`vlm_model_id_lower\` VARBINARY(2048) GENERATED ALWAYS AS (CAST(LOWER(\`vlm_model_id\`) AS BINARY)) STORED,
  \`model_issues_json\` JSON NULL,
  \`has_model_issues\` TINYINT(1) GENERATED ALWAYS AS (IF(JSON_TYPE(\`model_issues_json\`) = 'ARRAY' AND JSON_LENGTH(\`model_issues_json\`) > 0, 1, 0)) STORED,
  \`website_config_json\` JSON NULL,
  \`website_rebuild_pending\` TINYINT(1) NULL,
  \`chunk_settings_json\` JSON NULL,
  \`sangfor_file_parse_config_json\` JSON NULL,
  \`inherit_permission\` TINYINT(1) NULL DEFAULT 1,
  \`collection_permission_enabled\` TINYINT(1) NULL DEFAULT 0,
  \`collection_permission_task_enable\` TINYINT(1) NULL,
  \`collection_permission_task_run_id\` LONGBLOB NULL,
  \`collection_permission_task_step\` BIGINT NULL,
  \`collection_permission_task_json\` JSON NULL,
  \`collection_permission_task_updated_at\` DATETIME(3) NULL,
  \`collection_permission_version\` INT NOT NULL DEFAULT 0,
  \`sync_scope_version\` INT NOT NULL DEFAULT 0,
  \`rebuild_task_json\` JSON NULL,
  \`rebuild_task_run_id\` LONGBLOB NULL,
  \`rebuild_task_step\` BIGINT NULL,
  \`rebuild_task_updated_at\` DATETIME(3) NULL,
  \`vector_data_json\` JSON NULL,
  \`api_dataset_server_json\` JSON NULL,
  \`external_dataset_config_json\` JSON NULL,
  \`external_plugin_id_hash\` CHAR(64) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`is_deleted\` TINYINT(1) GENERATED ALWAYS AS (IF(\`delete_time\` IS NOT NULL, 1, 0)) STORED,
  \`auto_sync\` TINYINT(1) NULL,
  \`next_sync_at\` DATETIME(3) NULL,
  \`sync_all\` TINYINT(1) NULL DEFAULT 0,
  \`external_read_url\` MEDIUMTEXT NULL,
  \`default_permission\` INT NULL,
  \`api_server_json\` JSON NULL,
  \`feishu_server_json\` JSON NULL,
  \`yuque_server_json\` JSON NULL,
  \`dingtalk_server_json\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_ds_team_del_utime\` (\`team_id\`, \`delete_time\`, \`update_time\`, \`_id\`),
  KEY \`fg_ds_team_del_parent\` (\`team_id\`, \`delete_time\`, \`parent_id\`, \`_id\`),
  KEY \`fg_ds_team_model_issues\` (\`team_id\`, \`has_model_issues\`, \`delete_time\`, \`update_time\`, \`_id\`),
  KEY \`fg_ds_has_issues_id\` (\`has_model_issues\`, \`_id\`),
  KEY \`fg_ds_team_tmb\` (\`team_id\`, \`tmb_id\`, \`_id\`),
  KEY \`fg_ds_team_type_id\` (\`team_id\`, \`type\`, \`_id\`),
  KEY \`fg_ds_del_id\` (\`is_deleted\`, \`delete_time\`, \`_id\`),
  KEY \`fg_ds_perm_task_upd\` (\`is_deleted\`, \`collection_permission_task_updated_at\`, \`_id\`),
  KEY \`fg_ds_rebuild_task_upd\` (\`is_deleted\`, \`rebuild_task_updated_at\`, \`_id\`),
  KEY \`fg_ds_autosync\` (\`auto_sync\`, \`delete_time\`, \`_id\`),
  KEY \`fg_ds_vec_model_l\` (\`vector_model_id_lower\`, \`_id\`),
  KEY \`fg_ds_agent_model_l\` (\`agent_model_id_lower\`, \`_id\`),
  KEY \`fg_ds_vlm_model_l\` (\`vlm_model_id_lower\`, \`_id\`),
  KEY \`fg_ds_ext_plugin_active\` (\`type\`, \`external_plugin_id_hash\`, \`delete_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `dataset_ancestors` ER 闭包索引子表 DDL（承载文件夹 `ancestorIds` 数组成员反查）。
 */
export const DATASET_ANCESTOR_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`dataset_ancestors\` (
  \`team_id\` VARCHAR(24) NOT NULL,
  \`dataset_id\` VARCHAR(24) NOT NULL,
  \`ancestor_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL,
  PRIMARY KEY (\`dataset_id\`, \`seq\`),
  KEY \`fg_ds_anc_team_anc\` (\`team_id\`, \`ancestor_id\`, \`dataset_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
