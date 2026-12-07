import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  SandboxArchiveRunSchema,
  type SandboxArchiveRun
} from '@fastgpt/global/core/ai/sandbox/type';
import {
  GetAgentSandboxOpsArchiveRunQuerySchema,
  type GetAgentSandboxOpsArchiveRunQuery
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAgentSandboxOpsArchiveRun } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 按 runId 读取服务端权威异步冷归档进度与终态；未知、过期或中断时返回 404。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAgentSandboxOpsArchiveRunQuery>
): Promise<SandboxArchiveRun> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAgentSandboxOpsArchiveRunQuerySchema
  });

  const run = await getAgentSandboxOpsArchiveRun(query.runId);

  return SandboxArchiveRunSchema.parse(run);
}

export default NextAPI(handler);
