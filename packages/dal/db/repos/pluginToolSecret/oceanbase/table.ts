import type { ColumnType, RawBuilder } from 'kysely';

/** `PluginToolSecret` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const PluginToolSecretTableName = 'plugin_tool_secrets' as const;

/** `plugin_tool_secrets` 物理表行结构，与 Kysely 查询映射对称。 */
export type PluginToolSecretTable = {
  _id: string;
  team_id: string;
  tmb_id: string;
  plugin_id: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  source: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  name: ColumnType<Buffer | string, Buffer | RawBuilder<Buffer>, Buffer | RawBuilder<Buffer>>;
  description: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  secrets_val: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  create_time: Date;
  update_time: Date;
};

/** `plugin_tool_secrets` 物理表数据库类型映射。 */
export type PluginToolSecretDatabase = {
  [PluginToolSecretTableName]: PluginToolSecretTable;
};

/**
 * `plugin_tool_secrets` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * `plugin_id` / `source` / `name` 直接使用 `VARBINARY` 保存原始 UTF-8 字节：唯一约束与点查均走
 * NO-PAD 精确字节语义，对齐 MongoDB 尾空格区分，并免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const PLUGIN_TOOL_SECRET_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`plugin_tool_secrets\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARBINARY(1020) NOT NULL,
  \`source\` VARBINARY(512) NOT NULL,
  \`name\` VARBINARY(512) NOT NULL,
  \`description\` TEXT NULL,
  \`secrets_val\` JSON NULL,
  \`create_time\` DATETIME(3) NOT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_pts_owner_name_uniq\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`name\`),
  KEY \`fg_pts_owner_tool\` (\`team_id\`, \`tmb_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`),
  KEY \`fg_pts_team_src_plugin\` (\`team_id\`, \`source\`, \`plugin_id\`, \`create_time\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
