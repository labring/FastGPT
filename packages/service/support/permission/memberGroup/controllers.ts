import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import type { MemberGroupSummaryDTO } from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { parseHeaderCert } from '../auth/common';
import type { AuthModeType, AuthResponseType } from '../type';
import { memberGroupService } from './service';

/**
 * 兼容未迁入 DAL 的存量 Mongoose 调用方（如非 `.lean()` 文档或测试根用户夹具）在运行时传入 `ObjectId`：
 * 仅将非空对象归一为字符串，保持 `string` 与 `null`/`undefined` 原样透传，
 * 既守住 DAL 仓储层 `EntityIdStringSchema` 严进约束，也避免读取路径 `tryOid` 将 `ObjectId` 静默判空。
 * 待上游 `MongoTeam`/`MongoTeamMember` 全量迁入 DAL 后可移除。
 */
const coerceLegacyEntityId = (value: string): string =>
  value !== null && typeof value === 'object' ? String(value) : value;

/** 获取团队默认全员组（兼容存量 `ClientSession` 与运行时 `ObjectId` 调用方）。 */
export const getTeamDefaultGroup = async ({
  teamId,
  session
}: {
  teamId: string;
  session?: ClientSession;
}): Promise<MemberGroupSummaryDTO> =>
  memberGroupService.getTeamDefaultGroup({
    teamId: coerceLegacyEntityId(teamId),
    tx: bridgeClientSessionToDbSession(session, 'main')
  });

/** 按成员读取其所属成员组身份摘要及团队默认组（兼容存量 `ClientSession` 与运行时 `ObjectId` 调用方）。 */
export const getGroupsByTmbId = async ({
  tmbId,
  teamId,
  role,
  session
}: {
  tmbId: string;
  teamId: string;
  role?: `${GroupMemberRole}`[];
  session?: ClientSession;
}): Promise<MemberGroupSummaryDTO[]> =>
  memberGroupService.getGroupsByTmbId({
    tmbId: coerceLegacyEntityId(tmbId),
    teamId: coerceLegacyEntityId(teamId),
    role,
    tx: bridgeClientSessionToDbSession(session, 'main')
  });

/** 校验当前请求方是否具备指定群组的角色权限（root 或团队管理员直接放行）。 */
export const authGroupMemberRole = async ({
  groupId,
  role,
  ...props
}: {
  groupId: string;
  role: `${GroupMemberRole}`[];
} & AuthModeType): Promise<AuthResponseType> => {
  const result = await parseHeaderCert(props);
  const teamId = coerceLegacyEntityId(result.teamId);
  const tmbId = coerceLegacyEntityId(result.tmbId);
  const { isRoot } = result;
  if (isRoot) {
    return {
      ...result,
      permission: new TeamPermission({
        isOwner: true
      }),
      teamId,
      tmbId
    };
  }
  const normalizedGroupId = coerceLegacyEntityId(groupId);
  const [groupMember, tmb] = await Promise.all([
    injectRepo(GroupMemberRepoToken).findDisplayByGroupAndTmb({
      groupId: normalizedGroupId,
      tmbId
    }),
    getTmbInfoByTmbId({ tmbId })
  ]);

  // 团队管理员直接放行；群组成员按严格角色集合校验，跨版本未知角色 fail-closed 拒权（403）而非抛 500。
  if (
    tmb.permission.hasManagePer ||
    (groupMember && groupMember.role !== UNKNOWN_ENUM_VALUE && role.includes(groupMember.role))
  ) {
    return {
      ...result,
      permission: tmb.permission,
      teamId,
      tmbId
    };
  }
  return Promise.reject(TeamErrEnum.unAuthTeam);
};
