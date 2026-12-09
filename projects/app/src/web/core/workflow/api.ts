import { GET, POST } from '@/web/common/api/request';
import type {
  GetSandboxPackagesResponse,
  WorkflowDebugBody,
  WorkflowDebugResponse
} from '@fastgpt/global/openapi/core/workflow/api';

/** 获取代码沙盒支持的依赖与内置全局变量，调用方通过 TanStack Query 缓存复用。 */
export const getSandboxPackages = () =>
  GET<GetSandboxPackagesResponse>({
    url: '/core/workflow/getSandboxPackages',
    params: {},
    config: { deduplicate: true }
  });

export const postWorkflowDebug = (data: WorkflowDebugBody) =>
  POST<WorkflowDebugResponse>({
    url: '/core/workflow/debug',
    data: {
      ...data,
      mode: 'debug'
    },
    config: {
      timeout: 300000
    }
  });
