import type { ColumnType, GeneratedAlways } from 'kysely';

/** `SystemInstanceConfig` 在 OceanBase（MySQL 兼容模式）中的物理表名。 */
export const SystemInstanceConfigTableName = 'system_instance_configs' as const;

/** `system_instance_configs` 物理表行结构，与 Kysely 查询映射对称。 */
export type SystemInstanceConfigTable = {
  _id: string;
  domain: string | null;
  domain_uniq_key: GeneratedAlways<string>;
  schema_version: number | null;
  revision: number | null;
  overrides: ColumnType<unknown, string | null, string | null>;
  explicit_default_paths: ColumnType<unknown, string | null, string | null>;
  updated_by: ColumnType<unknown, string | null, string | null>;
  created_at: Date | null;
  updated_at: Date | null;
};

/** `system_instance_configs` 物理表数据库类型映射。 */
export type SystemInstanceConfigDatabase = {
  [SystemInstanceConfigTableName]: SystemInstanceConfigTable;
};

/**
 * `system_instance_configs` 原生 OceanBase 建表 DDL（静态字面量，供静态 DDL 护栏与迁移注册复用）。
 * 说明：借助非空生成列 `domain_uniq_key` 承载唯一键，既兼容早期缺 `domain` 的字符串主键遗留记录，
 * 又杜绝可空列直接入唯一索引导致的重复穿透。
 */
export const SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`system_instance_configs\` (
  \`_id\` VARCHAR(64) NOT NULL,
  \`domain\` VARCHAR(64) NULL,
  \`domain_uniq_key\` VARCHAR(64) GENERATED ALWAYS AS (COALESCE(\`domain\`, '')) STORED,
  \`schema_version\` INT NULL DEFAULT 1,
  \`revision\` INT NULL,
  \`overrides\` JSON NULL,
  \`explicit_default_paths\` JSON NULL,
  \`updated_by\` JSON NULL,
  \`created_at\` DATETIME(3) NULL,
  \`updated_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sys_cfg_domain_uniq\` (\`domain_uniq_key\`),
  KEY \`fg_sys_cfg_domain\` (\`domain\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
