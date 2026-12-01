import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  TestSandboxPvcResizeResponseSchema,
  type TestSandboxPvcResizeResponse
} from '@fastgpt/global/openapi/admin/system/instanceConfig/testSandboxPvcResize';
import { systemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/service';
import { testSandboxPvcResize } from '@fastgpt/service/core/ai/sandbox/application/pvcResize/probe';

/**
 * Admin API - 基于已保存的 Kubernetes 沙盒配置端到端实测动态 PVC 在线扩容能力。
 * 仅超级管理员 root 可调用；先刷新本进程实例配置快照，确保探测读取最新已保存配置。
 */
async function handler(req: ApiRequestProps): Promise<TestSandboxPvcResizeResponse> {
  await authSystemAdmin({ req });
  await systemInstanceConfig.refresh();

  const result = await testSandboxPvcResize();
  return TestSandboxPvcResizeResponseSchema.parse(result);
}

export default NextAPI(handler);
