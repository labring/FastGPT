import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  OutLinkMcpToolListQuerySchema,
  OutLinkMcpToolListResponseSchema,
  type OutLinkMcpToolListResponseType
} from '@fastgpt/global/openapi/support/outLink/api';

async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType
): Promise<OutLinkMcpToolListResponseType> {
  const { shareId } = parseApiInput({ req, querySchema: OutLinkMcpToolListQuerySchema }).query;
  const tools = await getOutLinkMcpTools(shareId);

  return OutLinkMcpToolListResponseSchema.parse(tools);
}

export default NextAPI(handler);
