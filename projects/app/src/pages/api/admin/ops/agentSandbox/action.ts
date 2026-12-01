import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  AgentSandboxOpsActionBodySchema,
  AgentSandboxOpsActionResponseSchema,
  type AgentSandboxOpsActionBody,
  type AgentSandboxOpsActionResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { executeAgentSandboxOpsAction } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 通过既有分布式租约与生命周期状态机执行单实例暂停或彻底删除。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<AgentSandboxOpsActionBody>
): Promise<AgentSandboxOpsActionResponse> {
  if (req.method !== 'POST') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { body } = parseApiInput({
    req,
    bodySchema: AgentSandboxOpsActionBodySchema
  });

  const result = await executeAgentSandboxOpsAction(body);

  return AgentSandboxOpsActionResponseSchema.parse(result);
}

export default NextAPI(handler);
