import type { ColumnType, Generated, Selectable } from 'kysely';

export const AppTableName = 'apps';
export const AppAncestorTableName = 'app_ancestors';
export const AppModelIssueTableName = 'app_model_issues';

export type AppOceanBaseRow = {
  _id: string;
  parent_id: string | null;
  ancestor_ids: ColumnType<unknown, string | null | undefined, string | null>;
  team_id: string;
  tmb_id: string;
  name: string | null;
  type: string;
  version: string | null;
  avatar: string | null;
  intro: string | null;
  intro_is_null: number;
  template_id: string | null;
  update_time: Date | null;
  update_time_is_null: number;
  create_time: Date | null;
  modules_json: ColumnType<unknown, string | null | undefined, string | null>;
  edges_json: ColumnType<unknown, string | null | undefined, string | null>;
  chat_config_json: ColumnType<unknown, string | null | undefined, string | null>;
  resource_refs_json: ColumnType<unknown, string | null | undefined, string | null>;
  plugin_data_json: ColumnType<unknown, string | null | undefined, string | null>;
  scheduled_trigger_config_json: ColumnType<unknown, string | null | undefined, string | null>;
  has_scheduled_trigger_config: Generated<number>;
  scheduled_trigger_next_time: Date | null;
  published_version_id: string | null;
  is_published: Generated<number>;
  model_issues_json: ColumnType<unknown, string | null | undefined, string | null>;
  has_model_issues: Generated<number>;
  inherit_permission: number | null;
  favourite: number | null;
  quick: number | null;
  is_pinned: number | null;
  pinned_at: Date | null;
  pin_rank: Generated<number>;
  pin_sort_time: Generated<Date | null>;
  default_permission: number | null;
  inited: number | null;
  delete_time: Date | null;
  is_deleted: Generated<number>;
};

export type AppSelectableRow = Selectable<AppOceanBaseRow>;

export type AppAncestorOceanBaseRow = {
  app_id: string;
  team_id: string;
  type: string;
  ancestor_id: string;
  depth: number;
};

export type AppModelIssueOceanBaseRow = {
  app_id: string;
  seq: number;
  model_id: string;
  model_id_hash: Generated<string>;
  status: string;
  model_type: string | null;
};

export type AppDatabase = {
  apps: AppOceanBaseRow;
  app_ancestors: AppAncestorOceanBaseRow;
  app_model_issues: AppModelIssueOceanBaseRow;
};

/**
 * `apps` 主表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - `name`/`avatar`/`intro`/`template_id` 采用 `MEDIUMTEXT NULL` 防无上限文本截断（并兼容历史缺省 `name` 脏行）；
 * - `intro_is_null` / `update_time_is_null` 精确保留 `null` 与 `undefined`（缺失）三态语义；
 * - `has_scheduled_trigger_config` / `has_model_issues` / `is_published` 生成列等价模拟 MongoDB 部分索引前缀与非空等值范围；
 * - `utf8mb4_bin` 保证与 MongoDB 一致的区分大小写等值与 24-hex 字典序语义。
 */
export const APP_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`apps\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`parent_id\` VARCHAR(24) NULL,
  \`ancestor_ids\` JSON NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`name\` MEDIUMTEXT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`version\` VARCHAR(32) NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`intro\` MEDIUMTEXT NULL,
  \`intro_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`template_id\` MEDIUMTEXT NULL,
  \`update_time\` DATETIME(3) NULL,
  \`update_time_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`create_time\` DATETIME(3) NULL,
  \`modules_json\` JSON NULL,
  \`edges_json\` JSON NULL,
  \`chat_config_json\` JSON NULL,
  \`resource_refs_json\` JSON NULL,
  \`plugin_data_json\` JSON NULL,
  \`scheduled_trigger_config_json\` JSON NULL,
  \`has_scheduled_trigger_config\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`scheduled_trigger_config_json\` IS NOT NULL THEN 1 ELSE 0 END) STORED,
  \`scheduled_trigger_next_time\` DATETIME(3) NULL,
  \`published_version_id\` VARCHAR(24) NULL,
  \`is_published\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`published_version_id\` IS NOT NULL THEN 1 ELSE 0 END) STORED,
  \`model_issues_json\` JSON NULL,
  \`has_model_issues\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`model_issues_json\` IS NOT NULL AND JSON_TYPE(\`model_issues_json\`) = 'ARRAY' AND JSON_LENGTH(\`model_issues_json\`) > 0 THEN 1 ELSE 0 END) STORED,
  \`inherit_permission\` TINYINT(1) NULL,
  \`favourite\` TINYINT(1) NULL,
  \`quick\` TINYINT(1) NULL,
  \`is_pinned\` TINYINT(1) NULL,
  \`pinned_at\` DATETIME(3) NULL,
  \`pin_rank\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`is_pinned\` = 1 THEN 1 ELSE 0 END) STORED,
  \`pin_sort_time\` DATETIME(3) GENERATED ALWAYS AS (CASE WHEN \`is_pinned\` = 1 THEN \`pinned_at\` ELSE \`update_time\` END) STORED,
  \`default_permission\` INT NULL,
  \`inited\` TINYINT(1) NULL,
  \`delete_time\` DATETIME(3) NULL,
  \`is_deleted\` TINYINT(1) GENERATED ALWAYS AS (CASE WHEN \`delete_time\` IS NOT NULL THEN 1 ELSE 0 END) STORED,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_team_update_id\` (\`team_id\`, \`delete_time\`, \`update_time\`, \`_id\`),
  KEY \`fg_app_team_create_id\` (\`team_id\`, \`delete_time\`, \`create_time\`, \`_id\`),
  KEY \`fg_app_team_pin_sort_id\` (\`team_id\`, \`delete_time\`, \`pin_rank\`, \`pin_sort_time\`, \`_id\`),
  KEY \`fg_app_team_type_del_id\` (\`team_id\`, \`type\`, \`delete_time\`, \`_id\`),
  KEY \`fg_app_team_parent_del_id\` (\`team_id\`, \`parent_id\`, \`delete_time\`, \`_id\`),
  KEY \`fg_app_team_del_pub_id\` (\`team_id\`, \`delete_time\`, \`is_published\`, \`_id\`),
  KEY \`fg_app_model_issues\` (\`team_id\`, \`delete_time\`, \`has_model_issues\`, \`type\`, \`update_time\`, \`_id\`),
  KEY \`fg_app_sched_due\` (\`has_scheduled_trigger_config\`, \`scheduled_trigger_next_time\`, \`_id\`),
  KEY \`fg_app_type_update_id\` (\`type\`, \`update_time\`, \`_id\`),
  KEY \`fg_app_team_tmb_id\` (\`team_id\`, \`tmb_id\`, \`_id\`),
  KEY \`fg_app_del_id\` (\`is_deleted\`, \`_id\`, \`team_id\`, \`parent_id\`),
  KEY \`fg_app_del_pub_id_type\` (\`is_deleted\`, \`is_published\`, \`_id\`, \`type\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `app_ancestors` 文件夹祖先闭包索引表 DDL（等价替代 MongoDB `ancestorIds` 多键部分索引反查）。
 */
export const APP_ANCESTOR_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_ancestors\` (
  \`app_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`type\` VARCHAR(64) NOT NULL,
  \`ancestor_id\` VARCHAR(24) NOT NULL,
  \`depth\` INT NOT NULL,
  PRIMARY KEY (\`app_id\`, \`ancestor_id\`),
  KEY \`fg_app_anc_team_type_anc\` (\`team_id\`, \`type\`, \`ancestor_id\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `app_model_issues` 应用模型问题索引子表 DDL（支撑按 `existingModelIds` 精确过滤与任意长度 `modelId` 检索）。
 */
export const APP_MODEL_ISSUE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_model_issues\` (
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL,
  \`model_id\` MEDIUMTEXT NOT NULL,
  \`model_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`model_id\`, 256)) STORED,
  \`status\` VARCHAR(64) NOT NULL,
  \`model_type\` VARCHAR(64) NULL,
  PRIMARY KEY (\`app_id\`, \`seq\`),
  KEY \`fg_ami_model_hash_app\` (\`model_id_hash\`, \`app_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
