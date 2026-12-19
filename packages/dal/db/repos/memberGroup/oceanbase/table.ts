import type { GeneratedAlways } from 'kysely';

export const MemberGroupTableName = 'team_member_groups';

export type MemberGroupOceanBaseRow = {
  _id: string;
  team_id: string;
  name: string;
  name_sha256: GeneratedAlways<string>;
  avatar: string | null;
  update_time: Date;
};

export type MemberGroupDatabase = {
  team_member_groups: MemberGroupOceanBaseRow;
};

/**
 * MemberGroup 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义；
 * `name_sha256` 存储生成的 SHA-256 摘要列，既支持任意长度组名与头像 URL，又保留尾部空格字节级唯一性，托管索引以 `fg_` 命名。
 */
export const MEMBER_GROUP_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_member_groups\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`name\` MEDIUMTEXT NOT NULL,
  \`name_sha256\` CHAR(64) GENERATED ALWAYS AS (SHA2(\`name\`, 256)) STORED NOT NULL,
  \`avatar\` MEDIUMTEXT NULL,
  \`update_time\` DATETIME(3) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmg_team_name\` (\`team_id\`, \`name_sha256\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
