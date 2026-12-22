export const TeamMemberTableName = 'team_members' as const;

export type TeamMemberOceanBaseRow = {
  _id: string;
  team_id: string;
  user_id: string;
  avatar: string | null;
  name: string | null;
  name_sort_key: Buffer | null;
  is_set_member_name: number | null;
  status: string | null;
  status_is_null: number;
  forbidden_before_pending_leave: number | null;
  create_time: Date | null;
  update_time: Date | null;
  last_switch_time: Date | null;
  role: string | null;
  role_is_null: number;
};

export type TeamMemberDatabase = {
  team_members: TeamMemberOceanBaseRow;
};

/**
 * `team_members` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * - 强制 `utf8mb4_bin` 确保 24-hex 字典序与 MongoDB 一致；
 * - `name_sort_key` 使用 `VARBINARY(1024)` 按原始 UTF-8 字节序（NO-PAD）建索引与排序，消除 `utf8mb4_bin` `PAD SPACE`
 *   忽略尾随空格导致的分页乱序（同时免疫 `NO_BACKSLASH_ESCAPES`），并覆盖 `buildPinyinNameSortKey` 607B 最坏长度至 MongoDB 1024B 索引键上限；
 * - `name` 对齐 `users.username` 与 Mongo（无 255 字符上限），使用 `MEDIUMTEXT` 承载长 SSO 用户名回退名；
 * - 建立 `fg_tmb_team_status_sort` 覆盖分桶分页与排序，`fg_tmb_user_team` 保障 `(user_id, team_id)` 唯一性；
 * - 提取 `status_is_null` 与 `role_is_null` 标量标志位，精确保留 `status`/`role` 显式 `null` 与字段缺失 `undefined` 的三态契约。
 */
export const TEAM_MEMBER_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`team_members\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`user_id\` VARCHAR(24) NOT NULL,
  \`avatar\` VARCHAR(1024) NULL,
  \`name\` MEDIUMTEXT NULL,
  \`name_sort_key\` VARBINARY(1024) NULL,
  \`is_set_member_name\` TINYINT(1) NULL,
  \`status\` VARCHAR(32) NULL,
  \`status_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`forbidden_before_pending_leave\` TINYINT(1) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`update_time\` DATETIME(3) NULL,
  \`last_switch_time\` DATETIME(3) NULL,
  \`role\` VARCHAR(32) NULL,
  \`role_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_tmb_user_team\` (\`user_id\`, \`team_id\`),
  KEY \`fg_tmb_team_id\` (\`team_id\`, \`_id\`),
  KEY \`fg_tmb_team_status_sort\` (\`team_id\`, \`status\`, \`name_sort_key\`, \`_id\`),
  KEY \`fg_tmb_team_role\` (\`team_id\`, \`role\`),
  KEY \`fg_tmb_user_status_switch\` (\`user_id\`, \`status\`, \`last_switch_time\`, \`team_id\`),
  KEY \`fg_tmb_user_status_create\` (\`user_id\`, \`status\`, \`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
