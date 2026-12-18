import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import { normalizeChatHistoryItemRes } from '@/web/core/chat/utils';
import {
  WorkflowDebugResponseSchema,
  type GetSandboxPackagesResponse,
  type WorkflowDebugBody,
  type WorkflowDebugResponse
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

  // 严格校验必需的 nodeResponses 映射与单步状态机协议（仅允许 run/skip），避免跨版本未知状态被误判为成功。
  const parsedNodeResponses = WorkflowDebugResponseSchema.shape.nodeResponses.parse(
    response.nodeResponses
  );

  const normalizedNodeResponses: WorkflowDebugResponse['nodeResponses'] = {};
  for (const [nodeId, entry] of Object.entries(parsedNodeResponses)) {
    normalizedNodeResponses[nodeId] = isPlainRecord(entry.response)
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
