import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { callOutLinkMcpTool } from '@/service/support/outLink/mcp/runtime';
import { withMcpOutLinkApiErrors } from '@/service/support/outLink/mcp/response';
import { getMcpAuthProxyFromHeaders } from '@/service/support/mcp/auth';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { OutLinkMcpToolCallBodySchema } from '@fastgpt/global/openapi/support/outLink/api';
import {
  McpServerToolCallResponseSchema,
  type McpServerToolCallResponse
} from '@fastgpt/global/openapi/support/mcpServer/api';

async function handler(req: ApiRequestProps): Promise<McpServerToolCallResponse> {
  return withMcpOutLinkApiErrors(async () => {
    const { body } = parseApiInput({ req, bodySchema: OutLinkMcpToolCallBodySchema });
    const text = await callOutLinkMcpTool({
      ...body,
      authProxy: getMcpAuthProxyFromHeaders(req.headers)
    });
    return McpServerToolCallResponseSchema.parse(text);
  });
}

export default NextAPI(handler);
