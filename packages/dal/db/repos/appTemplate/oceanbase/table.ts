import type { ColumnType, GeneratedAlways } from 'kysely';

export const AppTemplateTableName = 'app_templates';
export const AppTemplateTagTableName = 'app_template_tags';

export type AppTemplateOceanBaseRow = {
  _id: string;
  template_id: string;
  template_id_hash: GeneratedAlways<string>;
  name: string | null;
  intro: string | null;
  avatar: string | null;
  author: string | null;
  has_tags: number;
  type: string | null;
  is_active: number | null;
  is_promoted: number | null;
  promote_tags: ColumnType<unknown, string | null, string | null>;
  hide_tags: ColumnType<unknown, string | null, string | null>;
  recommend_text: string | null;
  experience_url: string | null;
  user_guide: ColumnType<unknown, string | null, string | null>;
  is_quick_template: number | null;
  sort_order: number | null;
  workflow: ColumnType<unknown, string | null, string | null>;
};

export type AppTemplateTagOceanBaseRow = {
  template_row_id: string;
  tag_order: number;
  tag: string;
  tag_hash: GeneratedAlways<string>;
};

export type AppTemplateDatabase = {
  app_templates: AppTemplateOceanBaseRow;
  app_template_tags: AppTemplateTagOceanBaseRow;
};

/**
 * AppTemplate 主表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * `has_tags` 区分 MongoDB 历史语义中 `tags` 缺失（`undefined`）与显式空数组（`[]`）。
 */
export const APP_TEMPLATE_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_templates\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`template_id\` MEDIUMTEXT NOT NULL,
  \`template_id_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`template_id\`, 256)) STORED NOT NULL,
  \`name\` MEDIUMTEXT NULL,
  \`intro\` MEDIUMTEXT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`author\` MEDIUMTEXT NULL,
  \`has_tags\` TINYINT(1) NOT NULL DEFAULT 0,
  \`type\` MEDIUMTEXT NULL,
  \`is_active\` TINYINT(1) NULL,
  \`is_promoted\` TINYINT(1) NULL,
  \`promote_tags\` JSON NULL,
  \`hide_tags\` JSON NULL,
  \`recommend_text\` MEDIUMTEXT NULL,
  \`experience_url\` MEDIUMTEXT NULL,
  \`user_guide\` JSON NULL,
  \`is_quick_template\` TINYINT(1) NULL,
  \`sort_order\` DOUBLE NULL,
  \`workflow\` JSON NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_app_tpl_template_id_hash\` (\`template_id_hash\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

/**
 * AppTemplate 标签关系子表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 通过 \`(tag_hash, template_row_id)\` 联合索引支撑 \`deleteByTag\` 级联删除，保留数组顺序 \`tag_order\`。
 */
export const APP_TEMPLATE_TAG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`app_template_tags\` (
  \`template_row_id\` VARCHAR(24) NOT NULL,
  \`tag_order\` INT NOT NULL,
  \`tag\` MEDIUMTEXT NOT NULL,
  \`tag_hash\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`tag\`, 256)) STORED NOT NULL,
  PRIMARY KEY (\`template_row_id\`, \`tag_order\`),
  KEY \`fg_app_tpl_tags_tag_hash\` (\`tag_hash\`, \`template_row_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
