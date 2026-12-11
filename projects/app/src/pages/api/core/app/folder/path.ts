import type { NextApiRequest } from 'next';
import type { ParentTreePathItemType } from '@fastgpt/global/common/parentFolder/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import {
  ReadPermissionVal,
  PerResourceTypeEnum
} from '@fastgpt/global/support/permission/constant';
import { AppRolePerMap } from '@fastgpt/global/support/permission/app/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetAppFolderPathQuerySchema,
  GetAppFolderPathResponseSchema
} from '@fastgpt/global/openapi/core/app/folder/api';
import { getAppFolderListScope, hasReadableAppFolderChild } from '@/service/core/app/visibleList';
import { getFolderParentPathItems } from '@fastgpt/service/common/parentFolder/ancestorIds';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';

async function handler(req: NextApiRequest): Promise<ParentTreePathItemType[]> {
  const { sourceId: appId, type = 'current' } = parseApiInput({
    req,
    querySchema: GetAppFolderPathQuerySchema
  }).query;
  if (!appId) return [];

  const {
    tmbId,
    teamId,
    permission: teamPer
  } = await authUserPer({
    req,
    authToken: true,
    per: ReadPermissionVal
  });

  const appRepo = injectRepo(AppRepoToken);

  /** 返回资源所在目录的面包屑路径（不含资源自身）；父级不是目录或不存在时返回空数组。 */
  const getContainingFolderPath = async () => {
    const parentLink = await appRepo.findActiveParentIdById({ id: appId, teamId });
    const parentFolderId = parentLink?.parentId ?? null;
    if (!parentFolderId) return [];

    const parentFolder = await appRepo.findFolderStructureNode({
      id: parentFolderId,
      teamId,
      activeOnly: true,
      folderTypes: [AppTypeEnum.folder, AppTypeEnum.toolFolder]
    });
    if (
      !parentFolder ||
      (parentFolder.type !== AppTypeEnum.folder && parentFolder.type !== AppTypeEnum.toolFolder)
    ) {
      return [];
    }
    const parentFolderType = parentFolder.type;

    return getFolderParentPathItems({
      folderId: parentFolderId,
      findFolder: (id) =>
        appRepo.findFolderPathNode({
          id: String(id),
          teamId,
          type: parentFolderType
        })
    });
  };

  if (type === 'parent') {
    // 编辑页传入的是资源 ID；先校验资源读取权限，再根据它的 parentId 回溯目录路径。
    await authApp({ req, authToken: true, appId, per: ReadPermissionVal });
    return GetAppFolderPathResponseSchema.parse(await getContainingFolderPath());
  }

  const folderScope = await getAppFolderListScope({ teamId, currentFolderId: appId });
  const folder = folderScope.folders.find(({ _id }) => _id === appId);
  if (!folder) {
    // 非目录资源（如 MCP/HTTP 工具集、应用）：工具选择器等入口会把它当作“当前节点”进入，
    // 此时没有目录导航语义，按真实读取权限校验后返回“所在目录路径 + 资源自身”。
    const { app } = await authApp({ req, authToken: true, appId, per: ReadPermissionVal });
    return GetAppFolderPathResponseSchema.parse([
      ...(await getContainingFolderPath()),
      { parentId: appId, parentName: app.name }
    ]);
  }

  // 仅导航目录可以通过后代资源授权浏览；这里同时记录自身是否有真实读取权限，供 UI 隐藏写操作。
  let hasFolderReadPermission = teamPer.isOwner;
  if (!teamPer.isOwner) {
    const [groups, orgSet] = await Promise.all([
      getGroupsByTmbId({ tmbId, teamId }),
      getOrgIdSetWithParentByTmbId({ teamId, tmbId })
    ]);
    const groupIds = groups.map(({ _id }) => String(_id));
    const orgIds = Array.from(orgSet).map(String);
    const readableResourceIds =
      await resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        resourceType: PerResourceTypeEnum.app,
        teamId,
        tmbId,
        groupIds,
        orgIds,
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: true,
        rolePerMap: AppRolePerMap
      });
    hasFolderReadPermission = readableResourceIds.some((id) => String(id) === appId);
    if (
      !hasFolderReadPermission &&
      !(await hasReadableAppFolderChild({
        teamId,
        folderIds: folderScope.folderIds,
        readableResourceIds
      }))
    ) {
      await authApp({ req, authToken: true, appId, per: ReadPermissionVal });
    }
  }

  const paths = await getFolderParentPathItems({
    folderId: type === 'current' ? appId : folder.parentId ? String(folder.parentId) : null,
    findFolder: (id) =>
      appRepo.findFolderPathNode({
        id: String(id),
        teamId,
        type: folder.type
      })
  });
  return GetAppFolderPathResponseSchema.parse(
    paths.map((path) =>
      path.parentId === appId
        ? { ...path, folderAccessMode: hasFolderReadPermission ? 'read' : 'navigate' }
        : path
    )
  );
}

export default NextAPI(handler);
