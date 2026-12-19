import type { GeneratedAlways } from 'kysely';

export const AppTemplateTypeTableName = 'app_template_types';

export type AppTemplateTypeOceanBaseRow = {
  _id: string;
  type_id: string;
  type_id_hash: GeneratedAlways<string>;
  type_name: string;
  type_order: number | null;
};

export type AppTemplateTypeDatabase = {
  app_template_types: AppTemplateTypeOceanBaseRow;
};

/**
 * AppTemplateType 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const APP_TEMPLATE_TYPE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_template_types\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`type_id\` VARCHAR(128) NOT NULL,
  \`type_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`type_id\`, 256)) STORED NOT NULL,
  \`type_name\` MEDIUMTEXT NOT NULL,
  \`type_order\` DOUBLE NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_app_tpl_types_type_id_hash\` (\`type_id_hash\`),
  KEY \`fg_app_tpl_types_order_id\` (\`type_order\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
