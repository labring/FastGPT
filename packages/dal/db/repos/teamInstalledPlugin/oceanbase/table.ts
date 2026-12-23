import type { ColumnType, GeneratedAlways, RawBuilder } from 'kysely';

/** `TeamInstalledPlugin` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const TeamInstalledPluginTableName = 'team_installed_plugins' as const;

/** `team_installed_plugins` 物理表行结构，与 Kysely 查询映射对称。 */
export type TeamInstalledPluginTable = {
  _id: string;
  team_id: string;
  plugin_type: string | null;
  plugin_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  plugin_id_key: GeneratedAlways<Buffer>;
  version: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  etag: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  install_source: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  status: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  package_source: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  confirmed_permissions: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  permissions_confirmed_at: Date | null;
  installed_by_tmb_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  installed_at: Date | null;
  updated_by_tmb_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  updated_at: Date | null;
  deleted_by_tmb_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  deleted_at: Date | null;
  create_time: Date | null;
  update_time: Date | null;
  installed: number | null;
};

/** `team_installed_plugins` 物理表数据库类型映射。 */
export type TeamInstalledPluginDatabase = {
  [TeamInstalledPluginTableName]: TeamInstalledPluginTable;
};

/**
 * `team_installed_plugins` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * `plugin_id_key` 以 STORED 生成列保存原始 UTF-8 字节：唯一约束、点查与排序均使用 `VARBINARY` NO-PAD 语义，
 * 对齐 MongoDB 尾空格区分与字节序排序，并免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_installed_plugins\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`plugin_type\` VARCHAR(32) NULL DEFAULT 'tool',
  \`plugin_id\` VARCHAR(512) NOT NULL,
  \`plugin_id_key\` VARBINARY(2048) GENERATED ALWAYS AS (CAST(\`plugin_id\` AS BINARY)) STORED NOT NULL,
  \`version\` VARCHAR(128) NULL,
  \`etag\` VARCHAR(255) NULL,
  \`install_source\` VARCHAR(64) NULL,
  \`status\` VARCHAR(32) NULL,
  \`package_source\` JSON NULL,
  \`confirmed_permissions\` JSON NULL,
  \`permissions_confirmed_at\` DATETIME(3) NULL,
  \`installed_by_tmb_id\` VARCHAR(64) NULL,
  \`installed_at\` DATETIME(3) NULL,
  \`updated_by_tmb_id\` VARCHAR(64) NULL,
  \`updated_at\` DATETIME(3) NULL,
  \`deleted_by_tmb_id\` VARCHAR(64) NULL,
  \`deleted_at\` DATETIME(3) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`installed\` TINYINT(1) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tip_team_plugin_uniq\` (\`team_id\`, \`plugin_id_key\`),
  KEY \`fg_tip_team_status_upd\` (\`team_id\`, \`status\`, \`update_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
