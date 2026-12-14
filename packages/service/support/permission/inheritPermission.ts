import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import type { ClientSession } from '../../common/mongo';
import {
  requirePermissionSession,
  resourcePermissionService,
  runWithResourcePermissionTx,
  type RequiredPermissionSession,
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
  } & ResourceTreePermissionSource &
    RequiredPermissionSession
) {
  const {
    resource,
    resourceType,
    session,
    tx,
    collaborators,
    oldParentCollaborators,
    newParentCollaborators
  } = props;
  const { effectiveTx } = requirePermissionSession({
    session,
    tx,
    operationName: 'syncChildrenPermission'
  });
  const oldCollaborators =
    oldParentCollaborators ??
    (await injectRepo(ResourcePermissionRepoToken).findByResource({
      resourceId: resource._id ? String(resource._id) : undefined,
      teamId: String(resource.teamId),
      resourceType,
      tx: effectiveTx
    }));
  const newCollaborators = newParentCollaborators ?? collaborators ?? oldCollaborators;

  return resourcePermissionService.syncResourceTreePermissions({
    ...props,
    oldParentCollaborators: oldCollaborators,
    newParentCollaborators: newCollaborators
  });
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
  session,
  tx
}: {
  resourceType: PerResourceTypeEnum;
  teamId: string;
  resourceId: string;
  collaborators: CollaboratorItemType[];
  oldParentCollaborators: CollaboratorItemType[];
} & RequiredPermissionSession) {
  const { effectiveTx } = requirePermissionSession({
    session,
    tx,
    operationName: 'syncCollaborators'
  });
  const normalizedTeamId = String(teamId);
  const normalizedResourceId = String(resourceId);
  const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);
  return runWithResourcePermissionTx({
    tx: effectiveTx,
    fn: async (activeTx) => {
      const oldResourceCollaborators = await resourcePermissionRepo.findByResource({
        teamId: normalizedTeamId,
        resourceType,
        resourceId: normalizedResourceId,
        tx: activeTx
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
        tx: activeTx
      });
      return newResourceCollaborators;
    }
  });
}

/** 恢复资源继承并同步完整子树。 */
export async function resumeInheritPermission(
  props: {
    resource: SyncChildrenPermissionResourceType;
    folderTypeList?: string[];
    resourceType: PerResourceTypeEnum;
    session?: ClientSession;
    tx?: DbSession;
  } & WritableResourceTreePermissionSource
) {
  return resourcePermissionService.resumeResourcePermissionInheritance(props);
}
