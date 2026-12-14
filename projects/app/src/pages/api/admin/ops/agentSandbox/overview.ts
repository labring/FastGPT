import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  GetAgentSandboxOpsOverviewResponseSchema,
  type GetAgentSandboxOpsOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { getAgentSandboxOpsOverviewData } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { getTeamNameMap } from '@fastgpt/service/support/user/team/utils';

/**
 * Admin Ops API - 获取 Agent 沙盒全局与团队配额水位、状态分布、存储占用、Top 占用团队及近 24h 异常事件汇总。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(req: ApiRequestProps): Promise<GetAgentSandboxOpsOverviewResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const overview = await getAgentSandboxOpsOverviewData();
  const teamNameMap = await getTeamNameMap(overview.topTeams.map((team) => team.teamId));

  return GetAgentSandboxOpsOverviewResponseSchema.parse({
    ...overview,
    topTeams: overview.topTeams.map((team) => ({
      ...team,
      teamName: teamNameMap.get(normalizeEntityId(team.teamId)) || null
    }))
  });
}

export default NextAPI(handler);
