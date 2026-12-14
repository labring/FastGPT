import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAgentSandboxOpsEventsQuerySchema,
  GetAgentSandboxOpsEventsResponseSchema,
  type GetAgentSandboxOpsEventsQueryInput,
  type GetAgentSandboxOpsEventsResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { listAgentSandboxOpsEventsData } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  enrichSandboxOpsEvents,
  resolveSandboxOpsKeywordUserIds
} from '@/service/admin/agentSandboxOps';

/**
 * Admin Ops API - 分页查询 Agent 沙盒异常事件列表并返回当前筛选口径下的错误分类计数汇总。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAgentSandboxOpsEventsQueryInput>
): Promise<GetAgentSandboxOpsEventsResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAgentSandboxOpsEventsQuerySchema
  });
  const { offset, pageSize } = normalizePagination(query);

  const matchedUserIds = query.keyword
    ? await resolveSandboxOpsKeywordUserIds({
        keyword: query.keyword,
        teamId: query.teamId
      })
    : [];

  const page = await listAgentSandboxOpsEventsData({
    range: query.range,
    level: query.level,
    operation: query.operation,
    errorCategory: query.errorCategory,
    teamId: query.teamId,
    sandboxId: query.sandboxId,
    keyword: query.keyword,
    matchedUserIds,
    offset,
    pageSize
  });

  const enrichedList = await enrichSandboxOpsEvents(page.list);

  return GetAgentSandboxOpsEventsResponseSchema.parse({
    total: page.total,
    list: enrichedList,
    summaryByCategory: page.summaryByCategory
  });
}

export default NextAPI(handler);
