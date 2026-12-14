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
import { enrichSandboxOpsEvents, enrichSandboxOpsInstances } from '@/service/admin/agentSandboxOps';

/**
 * Admin Ops API - 获取单个 Agent 沙盒实例详情、按需并发探测远端容器/指标/磁盘/持久卷状态，并返回近期异常事件。
 * 实例未激活或已回收但存在历史异常事件时返回 `instance: null, probes: null`。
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
  const [enrichedInstance, enrichedEvents] = await Promise.all([
    detail.instance
      ? enrichSandboxOpsInstances([detail.instance]).then(([item]) => item ?? null)
      : Promise.resolve(null),
    enrichSandboxOpsEvents(detail.recentEvents)
  ]);

  return GetAgentSandboxOpsDetailResponseSchema.parse({
    instance: enrichedInstance,
    probes: detail.probes,
    recentEvents: enrichedEvents
  });
}

export default NextAPI(handler);
