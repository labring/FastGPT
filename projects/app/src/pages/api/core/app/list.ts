/** @deprecated 使用 /api/core/app/listV2，旧接口仅保留兼容。 */
import { NextAPI } from '@/service/middleware/entry';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { type ApiRequestProps } from '@fastgpt/next/type';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getInteractiveAppIdSet } from '@fastgpt/service/core/app/version/controller';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { addSourceMember } from '@fastgpt/service/support/user/utils';
import { isPrivateResourceByCollaborators, sumPer } from '@fastgpt/global/support/permission/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppListParentScope } from '@fastgpt/dal/db/repos/app/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  ListAppBodySchema,
  ListAppResponseSchema,
  type ListAppBodyType,
  type ListAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';

const resolveListParentScope = (parentId: ParentIdType): AppListParentScope => {
  if (parentId === undefined) return { kind: 'none' };
  if (parentId === null || parentId === '') return { kind: 'rootOnly' };
  return isValidEntityId(parentId) ? { kind: 'singleParent', parentId } : { kind: 'none' };
};

const getEntityCreatedTimestamp = (id: string) =>
  new Date(Number.parseInt(id.slice(0, 8), 16) * 1000);

/*
  获取 APP 列表权限
  1. 校验 folder 权限和获取 team 权限（owner 单独处理）
  2. 获取 team 下所有 app 权限。获取我的所有组。并计算出我所有的app权限。
  3. 过滤我有权限的 app，并按 parentId 过滤目录层级
  4. 根据过滤条件获取 app 列表
  5. 遍历搜索出来的 app，并赋予资源自身 ACL 对应的权限
  6. 再根据 read 权限进行一次过滤。
*/

async function handler(req: ApiRequestProps<ListAppBodyType>): Promise<ListAppResponseType> {
  const { parentId, type, searchKey, sort, tmbIds, pinnedFirst } = parseApiInput({
    req,
    bodySchema: ListAppBodySchema
  }).body;

  const [{ tmbId, teamId, permission: teamPer }] = await Promise.all([
    authUserPer({
      req,
      authToken: true,
      authApiKey: true,
      per: ReadPermissionVal
    }),
    ...(parentId
      ? [
          authApp({
            req,
            authToken: true,
            authApiKey: true,
            appId: parentId,
            per: ReadPermissionVal
          })
        ]
      : [])
  ]);

  if (Array.isArray(tmbIds) && tmbIds.length === 0) {
    return ListAppResponseSchema.parse([]);
  }

  const [roleList, myGroupMap, myOrgSet] = await Promise.all([
    injectRepo(ResourcePermissionRepoToken).findByTeam({
      resourceType: PerResourceTypeEnum.app,
      teamId: String(teamId)
    }),
    getGroupsByTmbId({ tmbId, teamId }).then((item) => {
      const map = new Map<string, 1>();
      item.forEach((item) => {
        map.set(String(item._id), 1);
      });
      return map;
    }),
    getOrgIdSetWithParentByTmbId({ teamId, tmbId })
  ]);
  const roleListMap = new Map<string, (typeof roleList)[number][]>();
  roleList.forEach((item) => {
    const resourceId = String(item.resourceId);
    const list = roleListMap.get(resourceId) ?? [];
    list.push(item);
    roleListMap.set(resourceId, list);
  });
  const myPerList = roleList.filter(
    (item) =>
      String(item.tmbId) === String(tmbId) ||
      myGroupMap.has(String(item.groupId)) ||
      myOrgSet.has(String(item.orgId))
  );

  const myApps = await injectRepo(AppRepoToken).findList({
    filter: {
      teamId: String(teamId),
      allowedIds: teamPer.isOwner ? undefined : myPerList.map((item) => String(item.resourceId)),
      types: type ? (Array.isArray(type) ? type : [type]) : undefined,
      excludeHidden: !type,
      tmbIds,
      parentScope: searchKey ? { kind: 'none' } : resolveListParentScope(parentId),
      searchKey
    },
    sort,
    pinnedFirst,
    limit: searchKey ? 50 : undefined,
    includePinnedFields: pinnedFirst
  });

  const interactiveAppIds = await getInteractiveAppIdSet(myApps);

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
            isOwner: String(app.tmbId) === String(tmbId) || teamPer.isOwner
          });
        };
        const resourceClbs = roleListMap.get(String(app._id)) ?? [];
        return {
          Per: getPer(String(app._id)),
          privateApp: isPrivateResourceByCollaborators({ resourceClbs })
        };
      })();
      const { publishedVersionId: _publishedVersionId, ...rest } = app;
      return {
        ...rest,
        avatar: app.avatar,
        intro: app.intro ?? '',
        createTime: app.createTime ?? getEntityCreatedTimestamp(String(app._id)),
        parentId: app.parentId,
        permission: Per,
        private: privateApp,
        hasInteractiveNode: interactiveAppIds.has(String(app._id))
      };
    })
    .filter((app) => app.permission.hasReadPer);

  const list = await addSourceMember({ list: formatApps });
  return ListAppResponseSchema.parse(list);
}

export default NextAPI(handler);
