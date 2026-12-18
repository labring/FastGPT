import type { ColumnType } from 'kysely';

/** `PluginToolSecret` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const PluginToolSecretTableName = 'plugin_tool_secrets' as const;

/** `plugin_tool_secrets` 物理表行结构，与 Kysely 查询映射对称。 */
export type PluginToolSecretTable = {
  _id: string;
  team_id: string;
  tmb_id: string;
  plugin_id: string;
  source: string;
  name: string;
  description: string | null;
  secrets_val: ColumnType<unknown, string | null, string | null>;
  create_time: Date;
  update_time: Date;
};

/** `plugin_tool_secrets` 物理表数据库类型映射。 */
export type PluginToolSecretDatabase = {
  [PluginToolSecretTableName]: PluginToolSecretTable;
};

/** `plugin_tool_secrets` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。 */
export const PLUGIN_TOOL_SECRET_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`plugin_tool_secrets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`source\` VARCHAR(128) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  \`description\` TEXT NULL,
  \`secrets_val\` JSON NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_pts_owner_name_uniq\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`name\`),
  KEY \`fg_pts_owner_tool\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_pts_team_src_plugin\` (\`team_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
