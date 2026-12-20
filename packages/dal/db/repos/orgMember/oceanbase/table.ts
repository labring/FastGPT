export const OrgMemberTableName = 'team_org_members';

export type OrgMemberOceanBaseRow = {
  _id: string;
  team_id: string;
  org_id: string;
  tmb_id: string;
};

export type OrgMemberDatabase = {
  team_org_members: OrgMemberOceanBaseRow;
};

/**
 * OrgMember 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const ORG_MEMBER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_org_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`org_id\` VARCHAR(24) NOT NULL,
  \`tmb_id\` VARCHAR(24) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tom_team_org_tmb\` (\`team_id\`, \`org_id\`, \`tmb_id\`),
  KEY \`fg_tom_team_tmb\` (\`team_id\`, \`tmb_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
