import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import type { MemberGroupDTO } from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import type { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import type { ClientSession } from '../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../common/mongo/sessionRun';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { parseHeaderCert } from '../auth/common';
import type { AuthModeType, AuthResponseType } from '../type';
import { memberGroupService } from './service';

/** 获取团队默认全员组（兼容存量 `ClientSession` 调用方）。 */
export const getTeamDefaultGroup = async ({
  teamId,
  session
}: {
  teamId: string;
  session?: ClientSession;
}): Promise<MemberGroupDTO> =>
  memberGroupService.getTeamDefaultGroup({
    teamId,
    tx: bridgeClientSessionToDbSession(session, 'main')
  });

/** 按成员读取其所属成员组及团队默认组（兼容存量 `ClientSession` 调用方）。 */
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
}): Promise<MemberGroupDTO[]> =>
  memberGroupService.getGroupsByTmbId({
    tmbId,
    teamId,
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
  const { teamId, tmbId, isRoot } = result;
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
  const [groupMember, tmb] = await Promise.all([
    injectRepo(GroupMemberRepoToken).findByGroupAndTmb({ groupId, tmbId }),
    getTmbInfoByTmbId({ tmbId })
  ]);

  // Team admin or role check
  if (tmb.permission.hasManagePer || (groupMember && role.includes(groupMember.role))) {
    return {
      ...result,
      permission: tmb.permission,
      teamId,
      tmbId
    };
  }
  return Promise.reject(TeamErrEnum.unAuthTeam);
};
