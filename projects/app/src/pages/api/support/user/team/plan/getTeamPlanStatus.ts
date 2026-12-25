import { getClientPlanLevel } from '@fastgpt/global/support/wallet/sub/utils';
import type { NextApiRequest, NextApiResponse } from 'next';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { getTeamPlanStatus } from '@fastgpt/service/support/wallet/sub/utils';
import { getTeamPlanEntitlements } from '@fastgpt/service/support/wallet/sub/service';
import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { AppTypeList } from '@fastgpt/global/core/app/constants';
import { getVectorCountByTeamId } from '@fastgpt/service/common/vectorDB/controller';
import { countEffectiveTeamMembers } from '@fastgpt/service/support/user/team/controller';
import { appRegistrationService } from '@fastgpt/service/support/appRegistration/service';
import {
  GetTeamPlanStatusQuerySchema,
  GetTeamPlanStatusResponseSchema,
  GetTeamPlanEntitlementsResponseSchema,
  type GetTeamPlanStatusApiResponse
} from '@fastgpt/global/openapi/support/user/team/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: NextApiRequest,
  _res: NextApiResponse<any>
): Promise<GetTeamPlanStatusApiResponse> {
  const { scope, levelFormat } = parseApiInput({
    req,
    querySchema: GetTeamPlanStatusQuerySchema
  }).query;

  // 权益模式只读当前团队套餐，资源统计故障不应影响权限判断。
  if (scope === 'entitlements') {
    const { teamId } = await authCert({ req, authToken: true, allowAccountCancellation: true });
    const entitlements = await getTeamPlanEntitlements(teamId);
    return GetTeamPlanEntitlementsResponseSchema.parse({
      scope,
      ...entitlements
    });
  }

  const planStatusResult = await (async () => {
    try {
      const { teamId } = await authCert({
        req,
        authToken: true,
        allowAccountCancellation: true
      });

      const teamRepo = injectRepo(TeamRepoToken);
      const [
        planStatus,
        team,
        usedMember,
        usedAppAmount,
        usedDatasetSize,
        usedDatasetIndexSize,
        usedRegistrationCount
      ] = await Promise.all([
        getTeamPlanStatus({
          teamId
        }),
        teamRepo.savePointNotice
          ? teamRepo.findActiveInformTargetById({ id: teamId, useReadReplica: false })
          : undefined,
        countEffectiveTeamMembers(teamId),
        injectRepo(AppRepoToken).count({
          teamId: String(teamId),
          types: AppTypeList
        }),
        injectRepo(DatasetRepoToken).count({
          teamId: String(teamId),
          excludeFolder: true
        }),
        getVectorCountByTeamId(teamId),
        appRegistrationService.countTeamRegistrations({ teamId })
      ]);

      return {
        ...planStatus,
        pointReminder:
          !team ||
          planStatus.defaultPointThreshold === undefined ||
          planStatus.remainingPoints === null
            ? undefined
            : (team.pointReminder ?? 'default'),
        standard: planStatus.standard && {
          ...planStatus.standard,
          currentSubLevel: getClientPlanLevel(planStatus.standard.currentSubLevel, levelFormat),
          nextSubLevel: getClientPlanLevel(planStatus.standard.nextSubLevel, levelFormat)
        },
        usedMember,
        usedAppAmount,
        usedDatasetSize,
        usedDatasetIndexSize,
        usedRegistrationCount
      };
    } catch {
      return undefined;
    }
  })();

  return GetTeamPlanStatusResponseSchema.parse(planStatusResult);
}

export default NextAPI(handler);
