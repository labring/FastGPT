import type { GeneratedAlways } from 'kysely';

export const ResourcePermissionTableName = 'resource_permissions';

export type ResourcePermissionCollaboratorType = 'tmb' | 'group' | 'org';

export type ResourcePermissionOceanBaseRow = {
  _id: string;
  team_id: string;
  resource_type: string;
  resource_id: Buffer | string;
  resource_id_is_null: number;
  resource_name: Buffer | string;
  resource_unique_name: GeneratedAlways<Buffer | string>;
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
 * - 18 条 Mongo 部分/二级索引收敛为 5 条复合 B-tree 索引（`fg_rp_*` 均 <= 63 字节），
 *   并将 `tmbId`/`groupId`/`orgId` 三选一协作者列归一为 `(collaborator_type, collaborator_id)`；
 * - `resource_id` 与 `resource_name` 使用空字节串 `''` 非空哨兵规避 SQL `UNIQUE KEY` 中 `NULL != NULL` 漏洞；
 * - `resource_unique_name` 存储生成列在 `resource_id` 非空时收敛为空字节串 `UNHEX('')`，
 *   使已回填稳定 `resource_id` 且保留历史 `resource_name` 快照的行与新写入行按 `(team_id, resource_type, resource_id, collaborator_type, collaborator_id)` 唯一，
 *   同时保留仅含 `resource_name` 的历史行与团队级空键的唯一区分语义及 `resource_name` 回读快照；
 * - `resource_id_is_null` 区分团队级历史显式 `null`（`upsertCollaborator` 首次插入）与字段缺失（`replaceTeam`），
 *   不纳入唯一键，确保两态共享同一唯一约束槽位并保持 `findByTeam` 与 Mongo `$exists` 语义一致；
 * - `resource_id` 取 `VARBINARY(512)`、`resource_name` 取 `VARBINARY(1020)`（覆盖原 128/255 字符 UTF-8 上界），
 *   兼容历史非 24-hex 模型键并保持 `NO-PAD` 逐字节唯一与 `NO_BACKSLASH_ESCAPES` 反斜杠无损；
 * - `permission` 取 `BIGINT` 无损承载非负安全整数权限位（含 > 32 位存量值）及 SQL 按位过滤。
 */
export const RESOURCE_PERMISSION_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`resource_permissions\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`team_id\` VARCHAR(24) NOT NULL,
  \`resource_type\` VARCHAR(32) NOT NULL,
  \`resource_id\` VARBINARY(512) NOT NULL DEFAULT '',
  \`resource_id_is_null\` TINYINT(1) NOT NULL DEFAULT 0,
  \`resource_name\` VARBINARY(1020) NOT NULL DEFAULT '',
  \`resource_unique_name\` VARBINARY(1020) GENERATED ALWAYS AS (IF(LENGTH(\`resource_id\`) > 0, UNHEX(''), \`resource_name\`)) STORED NOT NULL,
  \`collaborator_type\` VARCHAR(16) NOT NULL,
  \`collaborator_id\` VARCHAR(24) NOT NULL,
  \`permission\` BIGINT NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_rp_uniq_res_clb\` (\`team_id\`, \`resource_type\`, \`resource_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_unique_name\`),
  KEY \`fg_rp_team_clb_type_id\` (\`team_id\`, \`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`_id\`, \`resource_id\`),
  KEY \`fg_rp_clb_type_res_team\` (\`collaborator_type\`, \`collaborator_id\`, \`resource_type\`, \`resource_id\`, \`team_id\`),
  KEY \`fg_rp_team_type_res_id\` (\`team_id\`, \`resource_type\`, \`resource_id\`, \`_id\`),
  KEY \`fg_rp_type_res\` (\`resource_type\`, \`resource_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
