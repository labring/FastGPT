import type { ColumnType, GeneratedAlways, RawBuilder } from 'kysely';

/** `SystemPluginToolTag` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemPluginToolTagTableName = 'system_plugin_tool_tags' as const;

/** `system_plugin_tool_tags` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemPluginToolTagTable = {
  _id: string;
  tag_id: ColumnType<string, string | RawBuilder<string>, string | RawBuilder<string>>;
  tag_id_key: GeneratedAlways<Buffer>;
  tag_name: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  tag_order: number | null;
  is_system: number | null;
};

/** `system_plugin_tool_tags` 物理表数据库类型映射。 */
export type SystemPluginToolTagDatabase = {
  [SystemPluginToolTagTableName]: SystemPluginToolTagTable;
};

/**
 * `system_plugin_tool_tags` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * `tag_id_key` 以 STORED 生成列保存原始 UTF-8 字节：唯一约束与点查均走 `VARBINARY` 的 NO-PAD 精确比较，
 * 对齐 MongoDB 尾空格区分语义，并免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍。
 */
export const SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_plugin_tool_tags\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`tag_id\` VARCHAR(255) NOT NULL,
  \`tag_id_key\` VARBINARY(1020) GENERATED ALWAYS AS (CAST(\`tag_id\` AS BINARY)) STORED NOT NULL,
  \`tag_name\` JSON NULL,
  \`tag_order\` DOUBLE NULL DEFAULT 0,
  \`is_system\` TINYINT(1) NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_spt_tag_id_uniq\` (\`tag_id_key\`),
  KEY \`fg_spt_tag_order\` (\`tag_order\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
