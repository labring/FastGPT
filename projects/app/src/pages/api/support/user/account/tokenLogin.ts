import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { getUserDetail } from '@fastgpt/service/support/user/controller';
import { activateUserRelatedTeams } from '@fastgpt/service/support/user/session';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import {
  OpenAPIUserSchema,
  type OpenAPIUserType
} from '@fastgpt/global/openapi/support/user/account/login/api';

async function handler(req: ApiRequestProps): Promise<OpenAPIUserType> {
  const { tmbId, userId, isRoot } = await authCert({
    req,
    authToken: true,
    allowAccountCancellation: true
  });
  const user = await getUserDetail({ tmbId, isRoot });

  pushTrack.dailyUserActive({
    uid: userId
  });
  void activateUserRelatedTeams(userId);

  // Remove sensitive information
  if (user.team.openaiAccount) {
    user.team.openaiAccount = {
      key: '',
      baseUrl: user.team.openaiAccount.baseUrl
    };
  }
  if (user.team.externalWorkflowVariables) {
    user.team.externalWorkflowVariables = Object.fromEntries(
      Object.keys(user.team.externalWorkflowVariables).map((key) => [key, ''])
    );
  }

  return OpenAPIUserSchema.parse(user);
}
export default NextAPI(handler);
