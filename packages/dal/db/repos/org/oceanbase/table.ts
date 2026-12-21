import type { GeneratedAlways } from 'kysely';

export const OrgTableName = 'team_orgs';

export type OrgOceanBaseRow = {
  _id: string;
  team_id: string;
  path_id: string;
  path_id_sha256: GeneratedAlways<string>;
  path: string;
  name: string;
  avatar: string | null;
  description: string | null;
  update_time: Date;
};

export type OrgDatabase = {
  team_orgs: OrgOceanBaseRow;
};

/**
 * Org 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值与前缀语义；
 * `path`/`name`/`avatar`/`description`/`path_id` 按无截断容量声明，并以 `path_id_sha256` + `path(191)` 前缀索引兼顾长字段与精确索引检索。
 */
export const ORG_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_orgs\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`path_id\` MEDIUMTEXT NOT NULL,
  \`path_id_sha256\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`path_id\`, 256)) STORED NOT NULL,
  \`path\` MEDIUMTEXT NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`description\` MEDIUMTEXT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_torg_team_path_id\` (\`team_id\`, \`path_id_sha256\`),
  KEY \`fg_torg_team_path\` (\`team_id\`, \`path\`(191))
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
