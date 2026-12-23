import type { ColumnType, GeneratedAlways, RawBuilder } from 'kysely';

/** `SystemPluginTool` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemPluginToolTableName = 'system_plugin_tools' as const;

/** `system_plugin_tools` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemPluginToolTable = {
  _id: string;
  plugin_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  plugin_id_key: GeneratedAlways<Buffer>;
  status: number | null;
  origin_cost: number | null;
  current_cost: number | null;
  has_token_fee: number | null;
  system_key_cost: number | null;
  plugin_order: number | null;
  promote_tags: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  hide_tags: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  secrets_val: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  secrets_disabled: number;
  input_list_val: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  associated_plugin_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  associated_plugin_id_key: GeneratedAlways<Buffer | null>;
  custom_config: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
};

/** `system_plugin_tools` 物理表数据库类型映射。 */
export type SystemPluginToolDatabase = {
  [SystemPluginToolTableName]: SystemPluginToolTable;
};

/**
 * `system_plugin_tools` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * `plugin_id_key` / `associated_plugin_id_key` 以 STORED 生成列保存原始 UTF-8 字节：精确点查、前缀 `LIKE` 与关联反查均使用
 * `VARBINARY` NO-PAD 字节语义，对齐 MongoDB 尾空格区分与边界匹配，并免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_plugin_tools\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`plugin_id\` VARCHAR(255) NOT NULL,
  \`plugin_id_key\` VARBINARY(1020) GENERATED ALWAYS AS (CAST(\`plugin_id\` AS BINARY)) STORED NOT NULL,
  \`status\` TINYINT NULL DEFAULT 1,
  \`origin_cost\` DOUBLE NULL DEFAULT 0,
  \`current_cost\` DOUBLE NULL DEFAULT 0,
  \`has_token_fee\` TINYINT(1) NULL DEFAULT 0,
  \`system_key_cost\` DOUBLE NULL DEFAULT 0,
  \`plugin_order\` DOUBLE NULL,
  \`promote_tags\` JSON NULL,
  \`hide_tags\` JSON NULL,
  \`secrets_val\` JSON NULL,
  \`secrets_disabled\` TINYINT(1) NOT NULL DEFAULT 0,
  \`input_list_val\` JSON NULL,
  \`associated_plugin_id\` VARCHAR(128) NULL,
  \`associated_plugin_id_key\` VARBINARY(512) GENERATED ALWAYS AS (CAST(\`associated_plugin_id\` AS BINARY)) STORED,
  \`custom_config\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sys_tool_plugin_id\` (\`plugin_id_key\`),
  KEY \`fg_sys_tool_plugin_order\` (\`plugin_order\`),
  KEY \`fg_sys_tool_assoc_plugin\` (\`associated_plugin_id_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
