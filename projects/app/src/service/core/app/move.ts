import type { ApiRequestProps } from '@fastgpt/next/type';
import { AppFolderTypeList, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import {
  ManagePermissionVal,
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { syncCollaborators } from '@fastgpt/service/support/permission/inheritPermission';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { appResourceTreePermissionAdapter } from '@fastgpt/service/core/app/service';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { shouldInheritResourcePermission } from '@fastgpt/service/support/permission/resourcePermissionPolicy';
import { checkMoveFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import {
  getFolderAncestorIdsFromParentId,
  rewriteFolderSubtreeAncestorIds
} from '@fastgpt/service/common/parentFolder/ancestorIds';
import { addAuditLog, getI18nAppType } from '@fastgpt/service/support/user/audit/util';
import { buildAppAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/app/controller';
import { getAppFolderTree, validateParentFolderType } from '@fastgpt/service/core/app/folderTree';

const logAppMove = ({
  tmbId,
  teamId,
  app,
  targetName
}: {
  tmbId: string;
  teamId: string;
  app: any;
  targetName: string;
}) => {
  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.MOVE_APP,
    resources: [buildAppAuditResource(app)],
    params: {
      appName: app.name,
      targetFolderName: targetName,
      appType: getI18nAppType(app.type)
    }
  });
};

/** 移动单个应用或文件夹，处理深度、权限继承与更新时间更新。 */
export const moveApp = async ({
  req,
  appId,
  parentId: rawParentId
}: {
  req: ApiRequestProps;
  appId: string;
  parentId: ParentIdType;
}) => {
  const parentId = rawParentId || null;
  const { app, teamId, tmbId } = await authApp({
    req,
    authToken: true,
    appId,
    per: ReadPermissionVal
  });

  let targetName = 'root';
  if (parentId) {
    const { app: targetApp } = await authApp({
      req,
      authToken: true,
      appId: parentId,
      per: ManagePermissionVal
    });
    targetName = targetApp.name;
  }

  if (app.parentId) {
    await authApp({ req, authToken: true, appId: app.parentId, per: ManagePermissionVal });
  } else if (!app.permission.hasManagePer) {
    return Promise.reject(AppErrEnum.unAuthApp);
  }
  if (parentId === null || !app.parentId) {
    await authUserPer({
      req,
      authToken: true,
      per: TeamAppCreatePermissionVal
    });
  }

  // 普通应用与工具分属两棵目录树，移动目标必须是同一棵树内的文件夹。
  await validateParentFolderType({ parentId, childType: app.type });

  const folderTree = getAppFolderTree(app.type);
  const isFolderType = (type: string) =>
    AppFolderTypeList.includes(type as AppTypeEnum) &&
    (!folderTree || getAppFolderTree(type) === folderTree);

  const appRepo = injectRepo(AppRepoToken);

  await checkMoveFolderDepth({
    resourceId: appId,
    targetParentId: parentId,
    findResource: (id) =>
      appRepo.findFolderStructureNode({
        id: String(id),
        teamId: String(app.teamId)
      }),
    findChildren: (childParentId) =>
      appRepo.listFolderStructureChildren({
        teamId: String(app.teamId),
        parentId: String(childParentId)
      }),
    isFolderType
  });

  await runInTransaction(
    async (tx) => {
      const isPathFolder = app.type === AppTypeEnum.folder || app.type === AppTypeEnum.toolFolder;
      const ancestorIds = isPathFolder
        ? await getFolderAncestorIdsFromParentId({
            parentId: parentId ? String(parentId) : null,
            findFolder: (id) =>
              appRepo.findFolderParentLink({
                id: String(id),
                teamId: String(app.teamId),
                type: app.type,
                tx
              })
          })
        : undefined;
      const rewriteDescendantPaths = async () => {
        if (!isPathFolder || !ancestorIds) return;
        await rewriteFolderSubtreeAncestorIds({
          rootId: appId,
          rootAncestorIds: ancestorIds,
          // 不显式传 maxDepth：路径重写要用实例配置的绝对层级上限，
          // 不能沿用只读遍历的 defaultSubtreeMaxDepth。
          findChildFolders: (parentIds) =>
            appRepo.listFolderLinksByParentIds({
              teamId: String(app.teamId),
              parentIds: parentIds.map(String),
              type: app.type,
              tx
            }),
          writeAncestorIds: (updates) =>
            appRepo.bulkUpdateFolderAncestorIds({
              teamId: String(app.teamId),
              type: app.type,
              updates,
              tx
            })
        });
      };

      // 路径和 parentId 在同一事务写入；权限非继承分支也必须更新后代路径。
      if (!shouldInheritResourcePermission(app.inheritPermission)) {
        await appRepo.moveById({
          id: appId,
          parentId: parentId ? String(parentId) : null,
          ...(ancestorIds ? { ancestorIds } : {}),
          updateTime: new Date(),
          tx
        });
        await rewriteDescendantPaths();
        return;
      }

      // 继承态，需要改内容，同时更新协作者（同一事务内必须串行读取）
      const parentClbs = await getResourceOwnedClbs({
        teamId: app.teamId,
        resourceId: parentId,
        resourceType: PerResourceTypeEnum.app,
        tx
      });
      const oldParentClbs = app.parentId
        ? await getResourceOwnedClbs({
            teamId: app.teamId,
            resourceId: app.parentId,
            resourceType: PerResourceTypeEnum.app,
            tx
          })
        : [];
      const oldResourceClbs = await getResourceOwnedClbs({
        teamId: app.teamId,
        resourceId: app._id,
        resourceType: PerResourceTypeEnum.app,
        tx
      });

      const newResourceClbs = await syncCollaborators({
        resourceId: app._id,
        resourceType: PerResourceTypeEnum.app,
        collaborators: parentClbs,
        oldParentCollaborators: oldParentClbs,
        tx,
        teamId: app.teamId
      });

      await resourcePermissionService.syncResourceTreePermissions({
        resource: app,
        resourceType: PerResourceTypeEnum.app,
        resourceTreeAdapter: appResourceTreePermissionAdapter,
        oldParentCollaborators: oldResourceClbs,
        newParentCollaborators: newResourceClbs,
        tx
      });

      await appRepo.moveById({
        id: appId,
        parentId: parentId ? String(parentId) : null,
        ...(ancestorIds ? { ancestorIds } : {}),
        inheritPermission: true,
        updateTime: new Date(),
        tx
      });
      await rewriteDescendantPaths();
    },
    {
      repos: [AppRepoToken, ResourcePermissionRepoToken],
      timeoutScope: 'commit'
    }
  );

  updateParentFoldersUpdateTime({ parentId: app.parentId });
  updateParentFoldersUpdateTime({ parentId });

  logAppMove({ tmbId, teamId, app, targetName });
};
