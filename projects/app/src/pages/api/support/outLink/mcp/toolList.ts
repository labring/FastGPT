import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';
import { withMcpOutLinkApiErrors } from '@/service/support/outLink/mcp/response';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { OutLinkMcpToolListQuerySchema } from '@fastgpt/global/openapi/support/outLink/api';
import {
  McpServerToolListResponseSchema,
  type McpServerToolListResponse
} from '@fastgpt/global/openapi/support/mcpServer/api';

async function handler(req: ApiRequestProps): Promise<McpServerToolListResponse> {
  return withMcpOutLinkApiErrors(async () => {
    const { shareId } = parseApiInput({ req, querySchema: OutLinkMcpToolListQuerySchema }).query;
    return McpServerToolListResponseSchema.parse(await getOutLinkMcpTools(shareId));
  });
}

export default NextAPI(handler, { redactQueryParams: ['shareId'] });
