import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import {
  assertDbSession,
  resourcePermissionService,
  type ResourceTreePermissionSource,
  type WritableResourceTreePermissionSource
} from './resourcePermissionService';
import { calculateInheritedResourceCollaborators } from './resourcePermissionPolicy';

export type SyncChildrenPermissionResourceType = {
  _id: string;
  type: string;
  teamId: string;
  /** Collection 树的固定范围；其他资源树无需提供。 */
  datasetId?: string;
  parentId?: ParentIdType;
  inheritPermission?: boolean;
};

/**
 * 兼容原有调用入口，按完整 ACL 快照同步所有继承子资源。
 * 新的父级权限更新必须传入 old/new 快照，避免父级删除后无法推导旧继承位。
 */
export async function syncChildrenPermission(
  props: {
    resource: SyncChildrenPermissionResourceType;
    folderTypeList?: string[];
    resourceType: PerResourceTypeEnum;
    collaborators?: CollaboratorItemType[];
    oldParentCollaborators?: CollaboratorItemType[];
    newParentCollaborators?: CollaboratorItemType[];
    tx: DbSession;
  } & ResourceTreePermissionSource
) {
  return resourcePermissionService.syncChildrenPermission(props);
}

/**
 * 移动资源时重算资源自身 ACL。
 * `oldParentCollaborators` 由调用方在更新 parentId 前传入，供旧继承位计算使用。
 */
export async function syncCollaborators({
  resourceType,
  teamId,
  resourceId,
  collaborators,
  oldParentCollaborators,
  tx
}: {
  resourceType: PerResourceTypeEnum;
  teamId: string;
  resourceId: string;
  collaborators: CollaboratorItemType[];
  oldParentCollaborators: CollaboratorItemType[];
  tx: DbSession;
}) {
  assertDbSession({ tx, operationName: 'syncCollaborators' });
  const normalizedTeamId = String(teamId);
  const normalizedResourceId = String(resourceId);
  const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);
  const oldResourceCollaborators = await resourcePermissionRepo.findByResource({
    teamId: normalizedTeamId,
    resourceType,
    resourceId: normalizedResourceId,
    tx
  });
  const newResourceCollaborators = calculateInheritedResourceCollaborators({
    oldParentCollaborators,
    newParentCollaborators: collaborators,
    childCollaborators: oldResourceCollaborators
  });

  await resourcePermissionRepo.replaceResource({
    teamId: normalizedTeamId,
    resourceType,
    resourceId: normalizedResourceId,
    collaborators: newResourceCollaborators,
    tx
  });
  return newResourceCollaborators;
}

/** 恢复资源继承并同步完整子树。 */
export async function resumeInheritPermission(
  props: {
    resource: SyncChildrenPermissionResourceType;
    folderTypeList?: string[];
    resourceType: PerResourceTypeEnum;
    tx?: DbSession;
  } & WritableResourceTreePermissionSource
) {
  return resourcePermissionService.resumeResourcePermissionInheritance(props);
}
