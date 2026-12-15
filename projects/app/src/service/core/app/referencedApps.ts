import type { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { UNKNOWN_ENUM_VALUE, type UnknownEnumValue } from '@fastgpt/global/common/zod/enum';
import type {
  AppEntityType,
  AppResourceType,
  ReferencedAppsResponse
} from '@fastgpt/global/core/app/type';
import { ReferencedAppsResponseSchema } from '@fastgpt/global/core/app/type';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { addSourceMember } from '@fastgpt/service/support/user/utils';
import {
  findPublishedAppVersionNames,
  findTeamAppsByPublishedResource
} from '@fastgpt/service/core/app/resourceLookup';

type PublishedApp = Pick<
  AppEntityType,
  '_id' | 'avatar' | 'name' | 'intro' | 'tmbId' | 'updateTime' | 'publishedVersionId'
> & {
  type: AppTypeEnum | UnknownEnumValue;
};

const resolveReferencedAppType = (type: AppTypeEnum | UnknownEnumValue): AppTypeEnum => {
  if (type === UNKNOWN_ENUM_VALUE) {
    throw new Error('Unexpected unknown app type in referenced apps response');
  }
  return type;
};
type ReferencedAppPagination = { offset: number; pageSize: number };

export type ListReadableReferencedAppsParams = {
  teamId: string;
  tmbId: string;
  isTeamOwner: boolean;
  resourceType: AppResourceType;
  resourceIds: string | string[];
  pagination?: ReferencedAppPagination;
};

/**
 * 按当前用户的 App 读取权限过滤引用结果。
 * hiddenCount 统计无权读取的 App，list 仅包含请求者可读取的 App。
 */
export const formatReadableReferencedApps = async ({
  apps,
  teamId,
  tmbId,
  isTeamOwner,
  pagination
}: {
  apps: PublishedApp[];
  teamId: string;
  tmbId: string;
  isTeamOwner: boolean;
  pagination?: ReferencedAppPagination;
}): Promise<ReferencedAppsResponse> => {
  const readableAppIds = await (async () => {
    if (isTeamOwner) return;

    const [groupIds, orgIds] = await Promise.all([
      getGroupsByTmbId({ tmbId, teamId }).then((items) => items.map((item) => String(item._id))),
      getOrgIdSetWithParentByTmbId({ teamId, tmbId }).then((ids) => Array.from(ids))
    ]);

    return new Set(
      await resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        resourceType: PerResourceTypeEnum.app,
        teamId,
        tmbId,
        groupIds,
        orgIds,
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: true
      })
    );
  })();

  const readableApps: PublishedApp[] = [];
  const hiddenOwners: { tmbId: string }[] = [];
  for (const app of apps) {
    if (
      isTeamOwner ||
      String(app.tmbId) === String(tmbId) ||
      readableAppIds?.has(String(app._id))
    ) {
      readableApps.push(app);
    } else if (!pagination) {
      hiddenOwners.push({ tmbId: String(app.tmbId) });
    }
  }
  const { offset, pageSize } = pagination ?? { offset: 0, pageSize: 100 };
  const visibleApps = readableApps.slice(offset, offset + pageSize);
  const publishedVersionNames = await findPublishedAppVersionNames(visibleApps);
  const formattedApps = visibleApps.map((app) => ({
    _id: String(app._id),
    name: app.name,
    avatar: app.avatar ?? undefined,
    intro: app.intro ?? '',
    tmbId: String(app.tmbId),
    type: resolveReferencedAppType(app.type),
    updateTime: app.updateTime ?? new Date(0),
    publishedVersionName: publishedVersionNames.get(String(app._id))
  }));

  const [list, hiddenAppsWithSourceMember] = await Promise.all([
    addSourceMember({ list: formattedApps }),
    addSourceMember({ list: hiddenOwners })
  ]);

  return {
    list,
    ...(pagination && { total: readableApps.length }),
    hiddenApps: hiddenAppsWithSourceMember.map(({ sourceMember }) => ({ sourceMember })),
    hiddenCount: apps.length - readableApps.length
  };
};

/**
 * 查询指定资源当前正式版本的引用应用，按更新时间排序并应用请求者的 App 读取权限。
 */
export const listReadableReferencedApps = async ({
  teamId,
  tmbId,
  isTeamOwner,
  resourceType,
  resourceIds,
  pagination
}: ListReadableReferencedAppsParams): Promise<ReferencedAppsResponse> => {
  const { apps } = await findTeamAppsByPublishedResource({
    teamId,
    type: resourceType,
    ids: resourceIds
  });
  apps.sort(
    (a, b) =>
      +(b.updateTime ? new Date(b.updateTime) : 0) - +(a.updateTime ? new Date(a.updateTime) : 0) ||
      String(b._id).localeCompare(String(a._id))
  );

  return ReferencedAppsResponseSchema.parse(
    await formatReadableReferencedApps({ apps, teamId, tmbId, isTeamOwner, pagination })
  );
};
