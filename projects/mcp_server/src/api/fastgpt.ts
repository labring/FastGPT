import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { GET, POST } from './request';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import {
  McpServerToolCallResponseSchema,
  McpServerToolListResponseSchema
} from '@fastgpt/global/openapi/support/mcpServer/api';
import type { OutLinkMcpToolCallBodyType } from '@fastgpt/global/openapi/support/outLink/api';
import z from 'zod';

export const getTools = (key: string) =>
  GET<Tool[]>({ url: '/support/mcp/server/toolList', params: { key } });

export const callTool = (
  data: { key: string; toolName: string; inputs: Record<string, any> },
  authProxy?: { username?: string; tmbId?: string }
) =>
  POST({
    url: '/support/mcp/server/toolCall',
    data,
    config: {
      headers: {
        ...(authProxy?.username && { [McpAuthProxyHeader.username]: authProxy.username }),
        ...(authProxy?.tmbId && { [McpAuthProxyHeader.tmbId]: authProxy.tmbId })
      }
    }
  });

export const getOutLinkTools = async (shareId: OutLinkMcpToolCallBodyType['shareId']) =>
  McpServerToolListResponseSchema.parse(
    await GET<unknown>({ url: '/support/outLink/mcp/toolList', params: { shareId } })
  );

export const callOutLinkTool = async (data: OutLinkMcpToolCallBodyType) =>
  McpServerToolCallResponseSchema.parse(
    await POST<unknown>({ url: '/support/outLink/mcp/toolCall', data })
  );

const OutLinkApiErrorSchema = z.object({
  statusText: z.string(),
  code: z.number(),
  message: z.string(),
  errorType: z.literal('UserError').optional()
});

/** 只读取主应用 OutLink 端点已经公开的业务错误。 */
export const getOutLinkApiErrorMessage = (error: unknown) => {
  const result = OutLinkApiErrorSchema.safeParse(error);
  if (!result.success) return undefined;

  const { code, statusText, message, errorType } = result.data;
  if (
    errorType === 'UserError' ||
    (Object.hasOwn(ERROR_RESPONSE, statusText) && ERROR_RESPONSE[statusText]?.code === code)
  ) {
    return message;
  }
};
