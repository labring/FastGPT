import type { ColumnType } from 'kysely';

/** `SystemModerationPlugin` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemModerationPluginTableName = 'system_moderation_plugins' as const;

/** `system_moderation_plugins` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemModerationPluginTable = {
  _id: string;
  plugin_id: string;
  source: string;
  version: string | null;
  enabled: number | null;
  secrets_val: ColumnType<unknown, string | null, string | null>;
  deleted: number | null;
  deleted_at: Date | null;
  deleted_by_tmb_id: string | null;
  create_time: Date | null;
  update_time: Date | null;
};

/** `system_moderation_plugins` 物理表数据库类型映射。 */
export type SystemModerationPluginDatabase = {
  [SystemModerationPluginTableName]: SystemModerationPluginTable;
};

/** `system_moderation_plugins` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。 */
export const SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_moderation_plugins\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`source\` VARCHAR(128) NOT NULL DEFAULT 'system',
  \`version\` VARCHAR(64) NULL,
  \`enabled\` TINYINT(1) NULL DEFAULT 0,
  \`secrets_val\` JSON NULL,
  \`deleted\` TINYINT(1) NULL DEFAULT 0,
  \`deleted_at\` DATETIME(3) NULL,
  \`deleted_by_tmb_id\` VARCHAR(64) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_smp_plugin_source_uniq\` (\`plugin_id\`, \`source\`),
  KEY \`fg_smp_enabled_update\` (\`enabled\`, \`update_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
