import type { ColumnType, GeneratedAlways, RawBuilder } from 'kysely';

/** `SystemModerationPlugin` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemModerationPluginTableName = 'system_moderation_plugins' as const;

/** `system_moderation_plugins` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemModerationPluginTable = {
  _id: string;
  plugin_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  plugin_id_key: GeneratedAlways<Buffer>;
  source: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  source_key: GeneratedAlways<Buffer>;
  version: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  enabled: number | null;
  secrets_val: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  deleted: number | null;
  deleted_at: Date | null;
  deleted_by_tmb_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  create_time: Date | null;
  update_time: Date | null;
};

/** `system_moderation_plugins` 物理表数据库类型映射。 */
export type SystemModerationPluginDatabase = {
  [SystemModerationPluginTableName]: SystemModerationPluginTable;
};

/**
 * `system_moderation_plugins` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * `plugin_id_key` / `source_key` 以 STORED 生成列保存原始 UTF-8 字节：唯一约束与点查均使用 `VARBINARY` NO-PAD 语义，
 * 对齐 MongoDB 尾空格区分，并免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_moderation_plugins\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`plugin_id_key\` VARBINARY(1020) GENERATED ALWAYS AS (CAST(\`plugin_id\` AS BINARY)) STORED NOT NULL,
  \`source\` VARCHAR(128) NOT NULL DEFAULT 'system',
  \`source_key\` VARBINARY(512) GENERATED ALWAYS AS (CAST(\`source\` AS BINARY)) STORED NOT NULL,
  \`version\` VARCHAR(64) NULL,
  \`enabled\` TINYINT(1) NULL DEFAULT 0,
  \`secrets_val\` JSON NULL,
  \`deleted\` TINYINT(1) NULL DEFAULT 0,
  \`deleted_at\` DATETIME(3) NULL,
  \`deleted_by_tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_smp_plugin_source_uniq\` (\`plugin_id_key\`, \`source_key\`),
  KEY \`fg_smp_enabled_update\` (\`enabled\`, \`update_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
