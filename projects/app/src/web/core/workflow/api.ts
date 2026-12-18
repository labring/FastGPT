import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import { normalizeChatHistoryItemRes } from '@/web/core/chat/utils';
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

export const postWorkflowDebug = async (
  data: WorkflowDebugBody
): Promise<WorkflowDebugResponse> => {
  const response = assertResponseObject(
    await POST<WorkflowDebugResponse>({
      url: '/core/workflow/debug',
      data: {
        ...data,
        mode: 'debug'
      },
      config: {
        timeout: 300000
      }
    }),
    'workflow debug'
  );

  if (!isPlainRecord(response.nodeResponses)) {
    return response;
  }

  const normalizedNodeResponses: WorkflowDebugResponse['nodeResponses'] = {};
  for (const [nodeId, entry] of Object.entries(response.nodeResponses)) {
    normalizedNodeResponses[nodeId] =
      isPlainRecord(entry) && isPlainRecord(entry.response)
        ? {
            ...entry,
            response: normalizeChatHistoryItemRes(entry.response)
          }
        : entry;
  }

  return {
    ...response,
    nodeResponses: normalizedNodeResponses
  };
};
