import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import {
  ManagePermissionVal,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { datasetResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/service';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { checkMoveFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import {
  getFolderAncestorIdsFromParentId,
  rewriteFolderSubtreeAncestorIds
} from '@fastgpt/service/common/parentFolder/ancestorIds';
import { syncCollaborators } from '@fastgpt/service/support/permission/inheritPermission';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { shouldInheritResourcePermission } from '@fastgpt/service/support/permission/resourcePermissionPolicy';
import { syncDatasetToCollections } from '@fastgpt/service/support/permission/collection/controller';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';

const logDatasetMove = ({
  tmbId,
  teamId,
  dataset,
  targetName
}: {
  tmbId: string;
  teamId: string;
  dataset: any;
  targetName: string;
}) => {
  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.MOVE_DATASET,
    resources: [buildDatasetAuditResource(dataset)],
    params: {
      datasetName: dataset.name,
      targetFolderName: targetName,
      datasetType: getI18nDatasetType(dataset.type)
    }
  });
};

export type PreparedMoveDataset = {
  id: string;
  parentId: string | null;
  dataset: Awaited<ReturnType<typeof authDataset>>['dataset'];
  tmbId: string;
  teamId: string;
  targetName: string;
};

/** 移动前只读准备：完成源/目标目录鉴权与层级深度校验，不产生任何数据库写入。 */
export const prepareMoveDataset = async ({
  req,
  id,
  parentId: rawParentId
}: {
  req: ApiRequestProps;
  id: string;
  parentId: ParentIdType;
}): Promise<PreparedMoveDataset> => {
  const parentId = rawParentId ? String(rawParentId) : null;
  const { dataset, tmbId, teamId } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: id,
    per: ReadPermissionVal
  });

  let targetName = 'root';
  if (parentId) {
    const { dataset: targetDataset } = await authDataset({
      req,
      authToken: true,
      authApiKey: true,
      datasetId: parentId,
      per: ManagePermissionVal
    });
    targetName = targetDataset.name;
  }
  if (dataset.parentId) {
    await authDataset({
      req,
      authToken: true,
      authApiKey: true,
      datasetId: dataset.parentId,
      per: ManagePermissionVal
    });
  } else if (!dataset.permission.hasManagePer) {
    return Promise.reject(DatasetErrEnum.unAuthDataset);
  }
  if (parentId === null || !dataset.parentId) {
    // 根目录移动仍需校验创建权限，认证方式与前面的资源鉴权保持一致。
    await authUserPer({
      req,
      authToken: true,
      authApiKey: true,
      per: TeamDatasetCreatePermissionVal
    });
  }

  const datasetRepo = injectRepo(DatasetRepoToken);
  const datasetTeamId = String(dataset.teamId);
  await checkMoveFolderDepth({
    resourceId: id,
    targetParentId: parentId,
    findResource: (resourceId) =>
      datasetRepo.findParentLinkById({ id: String(resourceId), teamId: datasetTeamId }),
    findChildren: (childParentId) =>
      datasetRepo.listParentLinksByParent({
        teamId: datasetTeamId,
        parentId: childParentId ? String(childParentId) : null
      }),
    isFolderType: (type) => type === DatasetTypeEnum.folder
  });

  return {
    id: String(id),
    parentId,
    dataset,
    tmbId,
    teamId,
    targetName
  };
};

/** 在调用方事务内执行目录移动、协作者继承同步与后代路径重写，提交后再记录移动审计。 */
export const applyMoveDatasetInTx = async ({
  prepared,
  tx
}: {
  prepared: PreparedMoveDataset;
  tx: DbSession;
}) => {
  const { id, parentId, dataset, tmbId, teamId, targetName } = prepared;
  const datasetRepo = injectRepo(DatasetRepoToken);
  const datasetTeamId = String(dataset.teamId);
  const isPathFolder = dataset.type === DatasetTypeEnum.folder;
  const ancestorIds = isPathFolder
    ? await getFolderAncestorIdsFromParentId({
        parentId,
        findFolder: (parentFolderId) =>
          datasetRepo.findParentLinkById({
            id: String(parentFolderId),
            teamId: datasetTeamId,
            folderOnly: true,
            tx
          })
      })
    : undefined;
  const rewriteDescendantPaths = async () => {
    if (!isPathFolder || !ancestorIds) return;
    await rewriteFolderSubtreeAncestorIds({
      rootId: id,
      rootAncestorIds: ancestorIds,
      // 不显式传 maxDepth：路径重写要用实例配置的绝对层级上限，
      // 不能沿用只读遍历的 defaultSubtreeMaxDepth。
      findChildFolders: (parentIds) =>
        datasetRepo.listParentLinksByParent({
          teamId: datasetTeamId,
          parentIds: parentIds.map(String),
          folderOnly: true,
          tx
        }),
      writeAncestorIds: (updates) =>
        datasetRepo.bulkUpdateFolderAncestorIds({
          teamId: datasetTeamId,
          updates,
          tx
        })
    });
  };

  // 路径和 parentId 在同一事务写入；权限非继承分支也必须更新后代路径。
  if (!shouldInheritResourcePermission(dataset.inheritPermission)) {
    await datasetRepo.moveById({
      id,
      parentId,
      ...(ancestorIds ? { ancestorIds } : {}),
      updateTime: new Date(),
      tx
    });
    await rewriteDescendantPaths();
  } else {
    // 继承态，需要改内容，同时更新协作者（同一事务内必须串行读取）
    const parentClbs = await getResourceOwnedClbs({
      teamId: dataset.teamId,
      resourceId: parentId,
      resourceType: PerResourceTypeEnum.dataset,
      tx
    });
    const oldParentClbs = dataset.parentId
      ? await getResourceOwnedClbs({
          teamId: dataset.teamId,
          resourceId: dataset.parentId,
          resourceType: PerResourceTypeEnum.dataset,
          tx
        })
      : [];
    const oldResourceClbs = await getResourceOwnedClbs({
      teamId: dataset.teamId,
      resourceId: id,
      resourceType: PerResourceTypeEnum.dataset,
      tx
    });
    const newResourceClbs = await syncCollaborators({
      teamId: dataset.teamId,
      resourceId: id,
      resourceType: PerResourceTypeEnum.dataset,
      collaborators: parentClbs,
      oldParentCollaborators: oldParentClbs,
      tx
    });

    // Dataset ACL 是完整有效快照。先同步 Collection，确保还能读取后代 Dataset 的旧快照。
    await syncDatasetToCollections({
      teamId: dataset.teamId,
      datasetId: String(dataset._id),
      oldEffectiveClbs: oldResourceClbs,
      newEffectiveClbs: newResourceClbs,
      tx
    });

    await resourcePermissionService.syncResourceTreePermissions({
      resource: dataset,
      resourceType: PerResourceTypeEnum.dataset,
      resourceTreeAdapter: datasetResourceTreePermissionAdapter,
      oldParentCollaborators: oldResourceClbs,
      newParentCollaborators: newResourceClbs,
      tx
    });
    await datasetRepo.moveById({
      id,
      parentId,
      ...(ancestorIds ? { ancestorIds } : {}),
      // 移入是授权行为：移入后始终按继承态处理（与上游 dataset 权限逻辑一致）
      inheritPermission: true,
      updateTime: new Date(),
      tx
    });
    await rewriteDescendantPaths();
  }

  tx.afterCommit(() => logDatasetMove({ tmbId, teamId, dataset, targetName }));
};

/** 移动单个知识库或文件夹，处理深度、权限继承与更新时间更新。 */
export const moveDataset = async ({
  req,
  id,
  parentId
}: {
  req: ApiRequestProps;
  id: string;
  parentId: ParentIdType;
}) => {
  const prepared = await prepareMoveDataset({ req, id, parentId });

  await runInTransaction(
    (tx) => applyMoveDatasetInTx({ prepared, tx }),
    withMongoCommitTimeout([
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      ResourcePermissionRepoToken
    ])
  );
};
