import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { callOutLinkMcpTool } from '@/service/support/outLink/mcp/runtime';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  OutLinkMcpToolCallBodySchema,
  OutLinkMcpToolCallResponseSchema,
  type OutLinkMcpToolCallResponseType
} from '@fastgpt/global/openapi/support/outLink/api';

async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType
): Promise<OutLinkMcpToolCallResponseType> {
  const { body } = parseApiInput({ req, bodySchema: OutLinkMcpToolCallBodySchema });
  const result = await callOutLinkMcpTool(body);

  return OutLinkMcpToolCallResponseSchema.parse(result);
}

export default NextAPI(handler);
