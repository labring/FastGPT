import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  AgentSandboxOpsArchiveBodySchema,
  AgentSandboxOpsArchiveResponseSchema,
  type AgentSandboxOpsArchiveBody,
  type AgentSandboxOpsArchiveResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { dispatchAgentSandboxOpsArchive } from '@fastgpt/service/core/ai/sandbox/application/ops';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 统一异步派发单实例或批量冷归档任务，返回服务端权威运行快照。
 * 仅超级管理员 root 可访问，社区版与商业版均开放。
 */
async function handler(
  req: ApiRequestProps<AgentSandboxOpsArchiveBody>
): Promise<AgentSandboxOpsArchiveResponse> {
  if (req.method !== 'POST') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { body } = parseApiInput({
    req,
    bodySchema: AgentSandboxOpsArchiveBodySchema
  });

  const result = await dispatchAgentSandboxOpsArchive(body);

  return AgentSandboxOpsArchiveResponseSchema.parse(result);
}

export default NextAPI(handler);
