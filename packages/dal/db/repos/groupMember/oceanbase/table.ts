export const GroupMemberTableName = 'team_group_members';

export type GroupMemberOceanBaseRow = {
  _id: string;
  group_id: string | null;
  tmb_id: string | null;
  role: string | null;
};

export type GroupMemberDatabase = {
  team_group_members: GroupMemberOceanBaseRow;
};

/**
 * GroupMember 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * `role` 保留可空以对齐 Mongo 历史缺失/`null` 角色语义（无筛选读归一化为 `'member'`，显式角色筛选不匹配 `NULL`）；
 * 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值语义，托管索引以 `fg_` 命名。
 */
export const GROUP_MEMBER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_group_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`group_id\` VARCHAR(24) NULL,
  \`tmb_id\` VARCHAR(24) NULL,
  \`role\` VARCHAR(32) NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_tgm_group_id\` (\`group_id\`, \`_id\`),
  KEY \`fg_tgm_group_tmb\` (\`group_id\`, \`tmb_id\`),
  KEY \`fg_tgm_tmb_id\` (\`tmb_id\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
