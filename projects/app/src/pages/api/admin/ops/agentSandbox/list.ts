import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAgentSandboxOpsListQuerySchema,
  GetAgentSandboxOpsListResponseSchema,
  type GetAgentSandboxOpsListQueryInput,
  type GetAgentSandboxOpsListResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { listAgentSandboxOpsInstancesData } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  enrichSandboxOpsInstances,
  resolveSandboxOpsKeywordUserIds
} from '@/service/admin/agentSandboxOps';

/**
 * Admin Ops API - 分页查询 Agent 沙盒实例列表（纯 Mongo 查询 + 批量反查业务名称，零容器穿透）。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAgentSandboxOpsListQueryInput>
): Promise<GetAgentSandboxOpsListResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAgentSandboxOpsListQuerySchema
  });
  const { offset, pageSize } = normalizePagination(query);

  const matchedUserIds = query.keyword
    ? await resolveSandboxOpsKeywordUserIds({
        keyword: query.keyword,
        teamId: query.teamId
      })
    : [];

  const page = await listAgentSandboxOpsInstancesData({
    status: query.status,
    sourceType: query.sourceType,
    teamId: query.teamId,
    keyword: query.keyword,
    matchedUserIds,
    onlyError: query.onlyError,
    onlyOutdatedImage: query.onlyOutdatedImage,
    offset,
    pageSize
  });

  const enrichedList = await enrichSandboxOpsInstances(page.list);

  return GetAgentSandboxOpsListResponseSchema.parse({
    total: page.total,
    list: enrichedList
  });
}

export default NextAPI(handler);
