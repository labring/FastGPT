import { DbUniqueConflictError } from '../../errors';
import type { ResourcePermissionCollaboratorIdOutput } from '../resourcePermission/repo.type';

/**
 * 校验团队级权限快照中的协作者主体不重复（按主体类型与小写归一化 ID 判重）。
 *
 * MongoDB 的部分唯一索引不覆盖同时缺少 `resourceId` 与 `resourceName` 的团队级 ACL 行，
 * 而 OceanBase 通过非空哨兵将其纳入 `fg_rp_uniq_res_clb` 唯一键。
 * 在双引擎 `replaceTeam` 删除旧行前统一调用本校验，确保两库以同一 `DbUniqueConflictError` 拒绝且保留原快照。
 */
export const assertUniqueTeamCollaboratorTargets = (
  collaborators: readonly ResourcePermissionCollaboratorIdOutput[]
): void => {
  const seenTargets = new Set<string>();

  for (const collaborator of collaborators) {
    const targetKey =
      collaborator.tmbId !== undefined
        ? `tmb:${collaborator.tmbId.toLowerCase()}`
        : collaborator.groupId !== undefined
          ? `group:${collaborator.groupId.toLowerCase()}`
          : `org:${collaborator.orgId.toLowerCase()}`;

    if (seenTargets.has(targetKey)) {
      throw new DbUniqueConflictError({
        table: 'resource_permissions',
        constraint: 'fg_rp_uniq_res_clb',
        message: 'Duplicate collaborator target in team permission snapshot'
      });
    }
    seenTargets.add(targetKey);
  }
};
