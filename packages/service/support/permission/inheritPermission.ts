import type { DbSession } from '@fastgpt/dal/db/types';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import type { ClientSession, Model } from '../../common/mongo';
import {
  resumeResourcePermissionInheritance,
  syncResourceTreePermissions,
  type ResourceTreePermissionAdapter,
  type ResourceTreePermissionSource,
  type WritableResourceTreePermissionSource
} from './resourcePermissionService';
import { resourcePermissionRepo } from './repository/resourcePermissionRepo';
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

const pickResourceTreeSource = <TAdapter extends ResourceTreePermissionAdapter>({
  resourceTreeAdapter,
  resourceModel,
  operationName
}: {
  resourceTreeAdapter?: TAdapter;
  resourceModel?: Model<any>;
  operationName: string;
}):
  | { resourceTreeAdapter: TAdapter; resourceModel?: never }
  | { resourceModel: Model<any>; resourceTreeAdapter?: never } => {
  if (resourceTreeAdapter !== undefined && resourceModel !== undefined) {
    throw new Error(
      `${operationName} accepts either resourceTreeAdapter or resourceModel, not both`
    );
  }
  if (resourceTreeAdapter !== undefined) {
    return { resourceTreeAdapter };
  }
  if (resourceModel !== undefined) {
    return { resourceModel };
  }
  throw new Error(`${operationName} requires resourceTreeAdapter or resourceModel`);
};

/**
 * 兼容原有调用入口，按完整 ACL 快照同步所有继承子资源。
 * 新的父级权限更新必须传入 old/new 快照，避免父级删除后无法推导旧继承位。
 */
export async function syncChildrenPermission({
  resource,
  resourceType,
  resourceTreeAdapter,
  resourceModel,
  session,
  tx,
  collaborators,
  oldParentCollaborators,
  newParentCollaborators
}: {
  resource: SyncChildrenPermissionResourceType;
  folderTypeList?: string[];
  resourceType: PerResourceTypeEnum;
  session?: ClientSession;
  tx?: DbSession;
  collaborators?: CollaboratorItemType[];
  oldParentCollaborators?: CollaboratorItemType[];
  newParentCollaborators?: CollaboratorItemType[];
} & ResourceTreePermissionSource) {
  const treeSource = pickResourceTreeSource({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'syncChildrenPermission'
  });
  const oldCollaborators =
    oldParentCollaborators ??
    (await resourcePermissionRepo.findByResource({
      resourceId: resource._id ? String(resource._id) : undefined,
      teamId: resource.teamId,
      resourceType,
      session,
      tx
    }));
  const newCollaborators = newParentCollaborators ?? collaborators ?? oldCollaborators;

  return syncResourceTreePermissions({
    resource,
    ...treeSource,
    resourceType,
    oldParentCollaborators: oldCollaborators,
    newParentCollaborators: newCollaborators,
    session,
    tx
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
  session?: ClientSession;
  tx?: DbSession;
}) {
  const oldResourceCollaborators = await resourcePermissionRepo.findByResource({
    teamId,
    resourceType,
    resourceId,
    session,
    tx
  });
  const newResourceCollaborators = calculateInheritedResourceCollaborators({
    oldParentCollaborators,
    newParentCollaborators: collaborators,
    childCollaborators: oldResourceCollaborators
  });

  await resourcePermissionRepo.replaceResource({
    teamId,
    resourceType,
    resourceId,
    collaborators: newResourceCollaborators,
    session,
    tx
  });
  return newResourceCollaborators;
}

/** 恢复资源继承并同步完整子树。 */
export async function resumeInheritPermission({
  resource,
  resourceTreeAdapter,
  resourceModel,
  resourceType,
  session,
  tx
}: {
  resource: SyncChildrenPermissionResourceType;
  folderTypeList?: string[];
  resourceType: PerResourceTypeEnum;
  session?: ClientSession;
  tx?: DbSession;
} & WritableResourceTreePermissionSource) {
  const treeSource = pickResourceTreeSource({
    resourceTreeAdapter,
    resourceModel,
    operationName: 'resumeInheritPermission'
  });
  return resumeResourcePermissionInheritance({
    resource,
    ...treeSource,
    resourceType,
    session,
    tx
  });
}
