import { authAppByTmbId } from '../app/auth';
import type { AppWithPermissionType } from '@fastgpt/global/core/app/type';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import type { EvaluationSchemaType } from '@fastgpt/global/core/app/evaluation/type';
import type { AuthModeType } from '../type';
import { MongoEvaluation } from '../../../core/app/evaluation/evalSchema';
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
  evaluation: EvaluationSchemaType;
  app?: AppWithPermissionType;
  tmbId: string;
  teamId: string;
}> => {
  const { teamId, tmbId, isRoot, authType } = await parseHeaderCert(props);
  const allowPendingLeave = authType === AuthUserTypeEnum.apikey;

  const [evaluation, tmbInfo] = await Promise.all([
    MongoEvaluation.findOne(
      {
        _id: evalId,
        teamId
      },
      'tmbId appId name'
    ).lean(),
    // 创建者快路径与已删应用清理分支都必须先校验成员资格，防止 pendingLeave 的 Web 会话旁路。
    getTmbInfoByTmbId({ tmbId, allowPendingLeave })
  ]);
  if (!evaluation) {
    return Promise.reject('Evaluation not found');
  }

  if (String(evaluation.tmbId) === tmbId) {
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
