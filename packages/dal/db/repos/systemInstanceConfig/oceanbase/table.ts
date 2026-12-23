import type { ColumnType, GeneratedAlways, RawBuilder } from 'kysely';

/** `SystemInstanceConfig` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemInstanceConfigTableName = 'system_instance_configs' as const;

/** `system_instance_configs` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemInstanceConfigTable = {
  _id: string;
  legacy_id: ColumnType<
    string | null,
    string | RawBuilder<string> | null,
    string | RawBuilder<string> | null
  >;
  legacy_id_uniq_key: GeneratedAlways<Buffer>;
  domain: string | null;
  domain_uniq_key: GeneratedAlways<Buffer>;
  schema_version: number | null;
  revision: number | null;
  overrides: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  explicit_default_paths: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  updated_by: ColumnType<unknown, RawBuilder<string> | null, RawBuilder<string> | null>;
  created_at: Date | null;
  updated_at: Date | null;
};

/** `system_instance_configs` 物理表数据库类型映射。 */
export type SystemInstanceConfigDatabase = {
  [SystemInstanceConfigTableName]: SystemInstanceConfigTable;
};

/**
 * `system_instance_configs` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * 说明：
 * - 物理主键固定为 24 位规范实体主键 `VARCHAR(24)`，历史非 24-hex 字符串身份无损保存在 `legacy_id`
 *   并在读映射边界还原为 DTO `_id`；
 * - `domain_uniq_key` / `legacy_id_uniq_key` 两个非空 `VARBINARY` 生成列承载唯一约束，分别覆盖域唯一与历史字符串身份唯一，
 *   并保持与 MongoDB 一致的 NO-PAD 尾空格区分语义；
 */
export const SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_instance_configs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`legacy_id\` VARCHAR(255) NULL,
  \`legacy_id_uniq_key\` VARBINARY(1020) GENERATED ALWAYS AS (CAST(COALESCE(\`legacy_id\`, \`_id\`) AS BINARY)) STORED NOT NULL,
  \`domain\` VARCHAR(64) NULL,
  \`domain_uniq_key\` VARBINARY(256) GENERATED ALWAYS AS (CAST(COALESCE(\`domain\`, '') AS BINARY)) STORED NOT NULL,
  \`schema_version\` INT NULL DEFAULT 1,
  \`revision\` INT NULL,
  \`overrides\` JSON NULL,
  \`explicit_default_paths\` JSON NULL,
  \`updated_by\` JSON NULL,
  \`created_at\` DATETIME(3) NULL,
  \`updated_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sys_cfg_domain_uniq\` (\`domain_uniq_key\`),
  UNIQUE KEY \`fg_sys_cfg_legacy_uniq\` (\`legacy_id_uniq_key\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
