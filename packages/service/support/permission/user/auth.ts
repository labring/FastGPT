import { type TeamTmbItemType } from '@fastgpt/global/support/user/team/type';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { type AuthModeType, type AuthResponseType } from '../type';
import { AuthUserTypeEnum, NullPermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import { authCert, parseHeaderCert } from '../auth/common';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import type { NodeHttpRequest } from '../../../types/http';

/* auth user role  */
export async function authUserPer(props: AuthModeType): Promise<
  AuthResponseType<TeamPermission> & {
    tmb: TeamTmbItemType;
  }
> {
  const result = await parseHeaderCert(props);
  const tmb = await getTmbInfoByTmbId({
    tmbId: result.tmbId,
    allowPendingLeave: result.authType === AuthUserTypeEnum.apikey
  });

  if (result.isRoot) {
    return {
      ...result,
      permission: new TeamPermission({
        isOwner: true
      }),
      tmb
    };
  }
  if (!tmb.permission.checkPer(props.per ?? NullPermissionVal)) {
    return Promise.reject(TeamErrEnum.unAuthTeam);
  }

  return {
    ...result,
    permission: tmb.permission,
    tmb
  };
}

export const authSystemAdmin = async ({ req }: { req: NodeHttpRequest }) => {
  try {
    const result = await authCert({ req, authToken: true });
    const user = await injectRepo(UserRepoToken).findUsernameById({
      id: result.userId
    });

    if (!user || user.username !== 'root') {
      return Promise.reject(ERROR_ENUM.unAuthorization);
    }
    return result;
  } catch (error) {
    throw error;
  }
};
