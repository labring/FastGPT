import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ClientSession } from '../../common/mongo';
import { resolveBridgedDbSession } from '../../common/mongo/sessionRun';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { type PermissionValueType } from '@fastgpt/global/support/permission/type';
import { getGroupsByTmbId } from './memberGroup/controllers';
import { Permission } from '@fastgpt/global/support/permission/controller';
import { type ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { getOrgIdSetWithParentByTmbId } from './org/controllers';
import { getCollaboratorId, sumPer } from '@fastgpt/global/support/permission/utils';
import { type SyncChildrenPermissionResourceType } from './inheritPermission';
import { resourcePermissionService } from './resourcePermissionService';
import type {
  CollaboratorItemDetailType,
  CollaboratorItemType
} from '@fastgpt/global/support/permission/collaborator';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { DEFAULT_ORG_AVATAR, DEFAULT_TEAM_AVATAR } from '@fastgpt/global/common/system/constants';

/**
 * 解析成员的资源权限，个人权限（包括 0）优先，否则合并成员组与组织权限。
 * 传入 tx 时所有读取复用调用方事务，避免漏读尚未提交的默认组并重复创建。
 */
export const getTmbPermission = async ({
  resourceType,
  teamId,
  tmbId,
  resourceId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tx?: DbSession;
} & (
  | {
      resourceType: 'team';
      resourceId?: undefined;
    }
  | {
      resourceType: Omit<PerResourceTypeEnum, 'team'>;
      resourceId: string;
    }
)): Promise<PermissionValueType | undefined> => {
  const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedTmbId = String(tmbId);
  const normalizedResourceId = resourceId !== undefined ? String(resourceId) : undefined;

  // Personal permission has the highest priority
  const tmbPer = await resourcePermissionRepo.findPermission({
    resourceType: resourceType as PerResourceTypeEnum,
    teamId: normalizedTeamId,
    resourceId: normalizedResourceId,
    collaborator: { tmbId: normalizedTmbId },
    tx
  });

  // could be 0
  if (tmbPer !== null) {
    return tmbPer;
  }

  // If there is no personal permission, get the group permission
  const [groups, orgIds] = await (async () => {
    if (tx) {
      // 同一个事务会话不支持并行查询；无事务时仍保留原有并发读取。
      const groups = await getGroupsByTmbId({
        tmbId: normalizedTmbId,
        teamId: normalizedTeamId,
        tx
      });
      const orgIds = await getOrgIdSetWithParentByTmbId({
        tmbId: normalizedTmbId,
        teamId: normalizedTeamId,
        tx
      });
      return [groups, orgIds] as const;
    }
    return Promise.all([
      getGroupsByTmbId({ tmbId: normalizedTmbId, teamId: normalizedTeamId }),
      getOrgIdSetWithParentByTmbId({ tmbId: normalizedTmbId, teamId: normalizedTeamId })
    ]);
  })();
  const permissions = await resourcePermissionRepo.findByCollaborators({
    resourceType: resourceType as PerResourceTypeEnum,
    teamId: normalizedTeamId,
    resourceId: normalizedResourceId,
    collaborators: [
      ...groups.map((group) => ({ groupId: String(group._id) })),
      ...Array.from(orgIds).map((orgId) => ({ orgId: String(orgId) }))
    ],
    tx
  });

  return sumPer(...permissions.map((item) => item.permission));
};

/**
 * 批量解析资源有效权限；成员组/组织由请求上下文提供，避免每个资源重复解析。
 * 个人记录（包括 0）优先于组/组织；只查询候选 ID，每 1000 个一批，缺失记录返回 0。
 */
export const getTmbPermissionMap = async ({
  resourceType,
  resourceIds,
  teamId,
  tmbId,
  groupIds,
  orgIds
}: {
  resourceType: PerResourceTypeEnum;
  resourceIds: string[];
  teamId: string;
  tmbId: string;
  groupIds: string[];
  orgIds: string[];
}): Promise<Map<string, PermissionValueType>> => {
  const normalizedTeamId = String(teamId);
  const normalizedTmbId = String(tmbId);
  const ids = [...new Set(resourceIds.map(String))];
  const personal = new Map<string, PermissionValueType>();
  const inherited = new Map<string, PermissionValueType>();
  const resourcePermissionRepo = injectRepo(ResourcePermissionRepoToken);
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const rows = await resourcePermissionRepo.findByResourceIdsAndCollaborators({
      resourceType,
      resourceIds: ids.slice(offset, offset + 1000),
      teamId: normalizedTeamId,
      collaborators: [
        { tmbId: normalizedTmbId },
        ...groupIds.map((groupId) => ({ groupId: String(groupId) })),
        ...orgIds.map((orgId) => ({ orgId: String(orgId) }))
      ]
    });
    for (const row of rows) {
      const id = String(row.resourceId);
      if (String(row.tmbId ?? '') === normalizedTmbId) personal.set(id, row.permission);
      else inherited.set(id, sumPer(inherited.get(id) ?? 0, row.permission) ?? 0);
    }
  }
  return new Map(ids.map((id) => [id, personal.get(id) ?? inherited.get(id) ?? 0]));
};

/**
 * Only get resource's owned clbs, not including parents'.
 */
export async function getResourceOwnedClbs({
  resourceType,
  teamId,
  resourceId,
  tx
}: {
  teamId: string;
  tx?: DbSession;
} & (
  | {
      resourceType: 'team';
      resourceId?: undefined;
    }
  | {
      resourceType: Omit<PerResourceTypeEnum, 'team'>;
      resourceId: ParentIdType;
    }
)) {
  return injectRepo(ResourcePermissionRepoToken).findByResource({
    resourceId:
      resourceId === null || resourceId === undefined || resourceId === ''
        ? undefined
        : String(resourceId),
    resourceType: resourceType as PerResourceTypeEnum,
    teamId: String(teamId),
    tx
  });
}

/** 批量读取同一团队、同一资源类型下多个资源的直属 ACL。 */
export async function getResourceOwnedClbsByResourceIds({
  resourceType,
  teamId,
  resourceIds,
  tx,
  // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
  session
}: {
  teamId: string;
  resourceIds: string[];
  resourceType: Omit<PerResourceTypeEnum, 'team'>;
  tx?: DbSession;
  session?: ClientSession;
}) {
  if (resourceIds.length === 0) return [];

  return injectRepo(ResourcePermissionRepoToken).findByResourceIds({
    resourceType: resourceType as PerResourceTypeEnum,
    teamId: String(teamId),
    resourceIds: resourceIds.map(String),
    tx: resolveBridgedDbSession({
      session,
      tx,
      datasource: 'main',
      operationName: 'getResourceOwnedClbsByResourceIds'
    })
  });
}

export const getClbsInfo = async ({
  clbs,
  teamId,
  ownerTmbId,
  showUsername
}: {
  clbs: CollaboratorItemType[];
  teamId: string;
  ownerTmbId?: string;
  showUsername?: boolean;
}): Promise<CollaboratorItemDetailType[]> => {
  const tmbIds: string[] = [];
  const orgIds: string[] = [];
  const groupIds: string[] = [];

  for (const clb of clbs) {
    if (clb.tmbId) tmbIds.push(clb.tmbId);
    if (clb.orgId) orgIds.push(clb.orgId);
    if (clb.groupId) groupIds.push(String(clb.groupId));
  }

  const [tmbInfos, orgInfos, groupInfos] = await Promise.all([
    tmbIds.length > 0
      ? injectRepo(TeamMemberRepoToken).listDisplaysWithUserByIds({
          teamId: String(teamId),
          ids: tmbIds.map(String)
        })
      : [],
    orgIds.length > 0
      ? injectRepo(OrgRepoToken).listDisplaysByIds({
          teamId: String(teamId),
          ids: orgIds.map(String)
        })
      : [],
    groupIds.length > 0
      ? injectRepo(MemberGroupRepoToken).listDisplaysByIds({ teamId: String(teamId), groupIds })
      : []
  ]);

  const infoMap = new Map(
    [...tmbInfos, ...orgInfos, ...groupInfos].map((info) => [info._id.toString(), info])
  );

  // userId -> username; batch query avoids N+1
  const userIds = tmbInfos.map((info) => info.userId).filter((id): id is string => Boolean(id));
  const users =
    showUsername && userIds.length > 0
      ? await injectRepo(UserRepoToken).listUsernamesByIds({ ids: userIds })
      : [];
  const userIdToUsername = new Map(users.map((u) => [u._id, u.username || undefined]));

  return clbs.map((clb) => {
    const info = infoMap.get(getCollaboratorId(clb));
    // username only exists for team members; truthiness guard covers null userId
    const username =
      showUsername && clb.tmbId && info && 'userId' in info && info.userId
        ? userIdToUsername.get(info.userId.toString())
        : undefined;

    return {
      ...clb,
      teamId,
      permission: new Permission({
        role: clb.permission,
        isOwner: Boolean(ownerTmbId && clb.tmbId && ownerTmbId === clb.tmbId)
      }),
      name: info?.name ?? 'Unknown name',
      avatar: info?.avatar || (clb.orgId ? DEFAULT_ORG_AVATAR : DEFAULT_TEAM_AVATAR),
      username
    };
  });
};

export const createResourceDefaultCollaborators = async ({
  resource,
  resourceType,
  tx,
  // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
  session,
  tmbId
}: {
  resource: SyncChildrenPermissionResourceType;
  resourceType: PerResourceTypeEnum;

  // should be provided when inheritPermission is true
  tx?: DbSession;
  session?: ClientSession;
  tmbId: string;
}) => {
  await resourcePermissionService.createResourcePermissions({
    resource,
    resourceType,
    tx: resolveBridgedDbSession({
      session,
      tx,
      datasource: 'main',
      operationName: 'createResourceDefaultCollaborators'
    }),
    tmbId
  });
};
