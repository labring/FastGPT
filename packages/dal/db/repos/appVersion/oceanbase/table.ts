import type { ColumnType, Generated, Selectable } from 'kysely';

export const AppVersionTableName = 'app_versions';
export const AppVersionResourceTableName = 'app_version_resources';
export const APP_VERSION_AUTOSAVE_UNIQUE_KEY = 'fg_av_autosave_uniq';

export type AppVersionOceanBaseRow = {
  _id: string;
  tmb_id: string | null;
  app_id: string;
  time: Date | null;
  nodes: ColumnType<unknown, string | null, string | null>;
  edges: ColumnType<unknown, string | null, string | null>;
  reference_snapshots: ColumnType<unknown, string | null | undefined, string | null>;
  chat_config: ColumnType<unknown, string | null | undefined, string | null>;
  is_publish: number | null;
  is_auto_save: number | null;
  auto_save_app_id: Generated<string | null>;
  version_name: string | null;
  resources: ColumnType<unknown, string | null | undefined, string | null>;
  resource_refs: ColumnType<unknown, string | null | undefined, string | null>;
};

export type AppVersionSelectableRow = Selectable<AppVersionOceanBaseRow>;

export type AppVersionResourceOceanBaseRow = {
  version_id: string;
  app_id: string;
  seq: number;
  resource_type: string;
  resource_id: string;
  resource_id_hash: Generated<string>;
  resource_id_lower_hash: Generated<string>;
};

export type AppVersionDatabase = {
  app_versions: AppVersionOceanBaseRow;
  app_version_resources: AppVersionResourceOceanBaseRow;
};

/**
 * `app_versions` 主表的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）原生建表 DDL。
 *
 * - `tmb_id` 保持与 MongoDB 物理 BSON String 一致的宽容列宽（`VARCHAR(64) NULL`），兼容历史非 24-hex 或缺省作者记录；
 * - `version_name` 无契约长度上限，直接选用 `MEDIUMTEXT NULL` 防 64KB 截断；
 * - `nodes`/`edges`/`reference_snapshots`/`chat_config`/`resources`/`resource_refs` 使用原生 `JSON` 列，
 *   精确保留 `chatConfig: {}`、`resources: []` 与 `NULL`（缺失）语义；
 * - `auto_save_app_id` 生成列配合 `UNIQUE KEY fg_av_autosave_uniq` 保障每个应用至多一条 `is_auto_save = 1` 草稿，
 *   非自动保存行生成 `NULL` 不互斥。
 */
export const APP_VERSION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_versions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(64) NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`time\` DATETIME(3) NULL,
  \`nodes\` JSON NULL,
  \`edges\` JSON NULL,
  \`reference_snapshots\` JSON NULL,
  \`chat_config\` JSON NULL,
  \`is_publish\` TINYINT(1) NULL,
  \`is_auto_save\` TINYINT(1) NULL,
  \`auto_save_app_id\` VARCHAR(24) GENERATED ALWAYS AS (CASE WHEN \`is_auto_save\` = 1 THEN \`app_id\` ELSE NULL END) STORED,
  \`version_name\` MEDIUMTEXT NULL,
  \`resources\` JSON NULL,
  \`resource_refs\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_av_autosave_uniq\` (\`auto_save_app_id\`),
  KEY \`fg_av_app_time_id\` (\`app_id\`, \`time\`, \`_id\`),
  KEY \`fg_av_app_pub_time_id\` (\`app_id\`, \`is_publish\`, \`time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * `app_version_resources` 资源快照倒排索引子表的 OceanBase 原生建表 DDL。
 *
 * - 替代 MongoDB `resources: { $elemMatch: ... }` 反查；完整原始快照（含显式 `[]`、损坏项与 `data.toolNames`）
 *   仍由主表 `app_versions.resources` 无损承载；
 * - 使用 `MEDIUMTEXT` + SHA-256 生成列支持任意长度资源/模型 ID 的区分大小写与大小写不敏感索引检索。
 */
export const APP_VERSION_RESOURCE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_version_resources\` (
  \`version_id\` VARCHAR(24) NOT NULL,
  \`app_id\` VARCHAR(24) NOT NULL,
  \`seq\` INT NOT NULL,
  \`resource_type\` VARCHAR(64) NOT NULL,
  \`resource_id\` MEDIUMTEXT NOT NULL,
  \`resource_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`resource_id\`, 256)) STORED,
  \`resource_id_lower_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(LOWER(\`resource_id\`), 256)) STORED,
  PRIMARY KEY (\`version_id\`, \`seq\`),
  KEY \`fg_avr_ver_type\` (\`version_id\`, \`resource_type\`),
  KEY \`fg_avr_type_rid_ver\` (\`resource_type\`, \`resource_id_hash\`, \`version_id\`),
  KEY \`fg_avr_type_ridl_ver\` (\`resource_type\`, \`resource_id_lower_hash\`, \`version_id\`),
  KEY \`fg_avr_app_ver\` (\`app_id\`, \`version_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
