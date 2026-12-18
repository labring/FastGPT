export const ResourcePermissionTableName = 'resource_permissions';

export type ResourcePermissionCollaboratorType = 'tmb' | 'group' | 'org';

export type ResourcePermissionOceanBaseRow = {
  _id: string;
  team_id: string;
  resource_type: string;
  resource_id: string;
  resource_name: string;
  collaborator_type: string;
  collaborator_id: string;
  permission: number | string;
};

export type ResourcePermissionDatabase = {
  resource_permissions: ResourcePermissionOceanBaseRow;
};

/**
 * `resource_permissions` 表的 OceanBase（MySQL 兼容模式）原生建表 DDL。
 *
 * 设计要点：
 * - 显式声明 `utf8mb4_bin` 保持与 MongoDB 一致的区分大小写等值与 24-hex `_id` 字典序游标语义；
 * - 17 条 Mongo 部分/二级索引收敛为 4 条复合 B-tree 索引（`fg_rp_*` 均 <= 63 字节），
 *   并将 `tmbId`/`groupId`/`orgId` 三选一协作者列归一为 `(collaborator_type, collaborator_id)`；
 * - `resource_id` 与 `resource_name` 使用空串 `''` 非空哨兵规避 SQL `UNIQUE KEY` 中 `NULL != NULL` 漏洞；
 * - `resource_id` 取 `VARCHAR(128)` 兼容历史非 24-hex 字符串模型资源 ID（如 `'model-with-manage'`）；
 * - `permission` 取 `BIGINT` 无损承载非负安全整数权限位（含 > 32 位存量值）及 SQL 按位过滤。
 */
export const RESOURCE_PERMISSION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`resource_permissions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`resource_type\` VARCHAR(32) NOT NULL,
  \`resource_id\` VARCHAR(128) NOT NULL DEFAULT '',
  \`resource_name\` VARCHAR(255) NOT NULL DEFAULT '',
  \`collaborator_type\` VARCHAR(16) NOT NULL,
  \`collaborator_id\` VARCHAR(24) NOT NULL,
  \`permission\` BIGINT NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_rp_uniq_res_clb\` (\`team_id\`, \`resource_type\`, \`resource_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_name\`),
  KEY \`fg_rp_team_clb_type_id\` (\`team_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`_id\`, \`resource_id\`),
  KEY \`fg_rp_clb_type_res_team\` (\`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`resource_id\`, \`team_id\`),
  KEY \`fg_rp_type_res\` (\`resource_type\`, \`resource_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
