import { authAppByTmbId } from '../app/auth';
import type { AppWithPermissionType } from '@fastgpt/global/core/app/type';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import type { EvaluationAuthDTO } from '@fastgpt/dal/db/repos/evaluation/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { AuthModeType } from '../type';
import { parseHeaderCert } from '../auth/common';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { getTmbInfoByTmbId } from '../../user/team/controller';

export const authEval = async ({
  evalId,
  per = ReadPermissionVal,
  ...props
}: AuthModeType & {
  evalId: string;
}): Promise<{
  evaluation: EvaluationAuthDTO;
  app?: AppWithPermissionType;
  tmbId: string;
  teamId: string;
}> => {
  const { teamId, tmbId, isRoot, authType } = await parseHeaderCert(props);
  const allowPendingLeave = authType === AuthUserTypeEnum.apikey;

  const [evaluation, tmbInfo] = await Promise.all([
    injectRepo(EvaluationRepoToken).findAuthByIdAndTeamId({
      id: evalId,
      teamId
    }),
    // 创建者快路径与已删应用清理分支都必须先校验成员资格，防止 pendingLeave 的 Web 会话旁路。
    getTmbInfoByTmbId({ tmbId, allowPendingLeave })
  ]);
  if (!evaluation) {
    return Promise.reject('Evaluation not found');
  }

  if (evaluation.tmbId === normalizeEntityId(tmbId)) {
    return {
      teamId,
      tmbId,
      evaluation
    };
  }

  let app: AppWithPermissionType | undefined;
  try {
    // App read per
    if (per === ReadPermissionVal) {
      ({ app } = await authAppByTmbId({
        tmbId,
        appId: evaluation.appId,
        per: ReadPermissionVal,
        isRoot,
        tmbInfo
      }));

      return {
        teamId,
        tmbId,
        evaluation,
        app
      };
    }

    // Write per
    ({ app } = await authAppByTmbId({
      tmbId,
      appId: evaluation.appId,
      per: ManagePermissionVal,
      isRoot,
      tmbInfo
    }));
  } catch (error) {
    // If app does not exist, allow operation (app was deleted, allow eval cleanup)
    if (error !== AppErrEnum.unExist) {
      throw error;
    }
  }

  return {
    teamId,
    tmbId,
    evaluation,
    app
  };
};
