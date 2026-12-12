import { injectRepo } from '@fastgpt/dal/db/container';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import type { MemberGroupDTO } from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  TeamApikeyCreateRoleVal,
  TeamAppCreateRoleVal,
  TeamDatasetCreateRoleVal,
  TeamSkillCreateRoleVal
} from '@fastgpt/global/support/permission/user/constant';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import type { ClientSession } from '../../../common/mongo';
import { resolveBridgedDbSession } from '../../../common/mongo/sessionRun';
import { serviceEnv } from '../../../env';
import { resourcePermissionService } from '../resourcePermissionService';

const defaultTeamBasicRole =
  TeamAppCreateRoleVal |
  TeamSkillCreateRoleVal |
  TeamDatasetCreateRoleVal |
  TeamApikeyCreateRoleVal;

/**
 * 创建团队默认全员组，并按环境配置初始化团队级基础权限。
 * 调用方传入事务会话时复用现有事务，否则为组和权限写入开启独立事务。
 */
export async function createTeamDefaultGroup({
  teamId,
  avatar,
  tx,
  // 过渡期兼容 Pro 存量 ClientSession 调用，WP 3.3a-3 迁净 Pro 后移除。
  session
}: {
  teamId: string;
  avatar?: string;
  tx?: DbSession;
  session?: ClientSession;
}): Promise<MemberGroupDTO> {
  // 兼容未迁入 DAL 的存量 Mongoose 调用方传入运行时 ObjectId；待上游团队模型迁入 DAL 后可移除。
  const normalizedTeamId = teamId !== null && typeof teamId === 'object' ? String(teamId) : teamId;
  const externalTx = resolveBridgedDbSession({
    session,
    tx,
    datasource: 'main',
    operationName: 'createTeamDefaultGroup'
  });

  const create = async (activeTx: DbSession): Promise<MemberGroupDTO> => {
    const group = await injectRepo(MemberGroupRepoToken).create({
      data: {
        teamId: normalizedTeamId,
        name: DefaultGroupName,
        ...(avatar !== undefined ? { avatar } : {})
      },
      tx: activeTx
    });

    if (serviceEnv.DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED) {
      await resourcePermissionService.updateTeamCollaborator({
        teamId: normalizedTeamId,
        collaborator: { groupId: group._id },
        permission: defaultTeamBasicRole,
        tx: activeTx
      });
    }

    return group;
  };

  return externalTx
    ? create(externalTx)
    : runInTransaction(create, {
        repos: [MemberGroupRepoToken, ResourcePermissionRepoToken],
        timeoutScope: 'commit'
      });
}
