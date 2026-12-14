import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { isPrivateResourceByCollaborators, sumPer } from '@fastgpt/global/support/permission/utils';
import { getGroupsByTmbId } from '../../../../support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '../../../../support/permission/org/controllers';

/**
 * 获取用户级别的个人可用的工作流工具, 包括：
 * mcp 工具, http 工具, 工作流工具
 */
export const getUserAvaliableWorkflowTools = async ({
  teamId,
  tmbId
}: {
  teamId: string;
  tmbId: string;
}) => {
  // Get team all app permissions
  const [roleList, myGroupMap, myOrgSet] = await Promise.all([
    injectRepo(ResourcePermissionRepoToken).findByTeam({
      resourceType: PerResourceTypeEnum.app,
      teamId: String(teamId)
    }),
    getGroupsByTmbId({
      tmbId,
      teamId
    }).then((item) => {
      const map = new Map<string, 1>();
      item.forEach((item) => {
        map.set(String(item._id), 1);
      });
      return map;
    }),
    getOrgIdSetWithParentByTmbId({
      teamId,
      tmbId
    })
  ]);
  // Get my permissions
  const myPerList = roleList.filter(
    (item) =>
      String(item.tmbId) === String(tmbId) ||
      myGroupMap.has(String(item.groupId)) ||
      myOrgSet.has(String(item.orgId))
  );
  const roleListMap = new Map<string, (typeof roleList)[number][]>();
  roleList.forEach((item) => {
    const resourceId = String(item.resourceId);
    const list = roleListMap.get(resourceId) ?? [];
    list.push(item);
    roleListMap.set(resourceId, list);
  });

  const myApps = await injectRepo(AppRepoToken).listActiveWorkflowTools({
    teamId,
    types: [AppTypeEnum.httpToolSet, AppTypeEnum.mcpToolSet]
  });

  // Add app permission and filter apps by read permission
  const formatApps = myApps
    .map((app) => {
      const { Per, privateApp } = (() => {
        const getPer = (appId: string) => {
          const tmbRole = myPerList.find(
            (item) => String(item.resourceId) === appId && !!item.tmbId
          )?.permission;
          const groupAndOrgRole = sumPer(
            ...myPerList
              .filter(
                (item) => String(item.resourceId) === appId && (!!item.groupId || !!item.orgId)
              )
              .map((item) => item.permission)
          );

          return new AppPermission({
            role: tmbRole ?? groupAndOrgRole,
            isOwner: String(app.tmbId) === String(tmbId)
          });
        };

        const resourceClbs = roleListMap.get(String(app._id)) ?? [];

        return {
          Per: getPer(String(app._id)),
          privateApp: isPrivateResourceByCollaborators({
            resourceClbs
          })
        };
      })();

      return {
        ...app,
        parentId: app.parentId,
        permission: Per,
        private: privateApp
      };
    })
    .filter((app) => app.permission.hasReadPer);

  return formatApps;
};
