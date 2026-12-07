import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAgentSandboxOpsDetailQuerySchema,
  GetAgentSandboxOpsDetailResponseSchema,
  type GetAgentSandboxOpsDetailQuery,
  type GetAgentSandboxOpsDetailResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAgentSandboxOpsInstanceDetailData } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { enrichSandboxOpsInstances } from '@/service/admin/agentSandboxOps';

/**
 * Admin Ops API - 获取单个 Agent 沙盒实例详情并按需并发探测远端容器、CPU/内存、磁盘与持久卷状态。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAgentSandboxOpsDetailQuery>
): Promise<GetAgentSandboxOpsDetailResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAgentSandboxOpsDetailQuerySchema
  });

  const detail = await getAgentSandboxOpsInstanceDetailData({
    sandboxId: query.sandboxId
  });
  const [enrichedInstance] = await enrichSandboxOpsInstances([detail.instance]);

  return GetAgentSandboxOpsDetailResponseSchema.parse({
    ...detail,
    instance: enrichedInstance
  });
}

export default NextAPI(handler);
