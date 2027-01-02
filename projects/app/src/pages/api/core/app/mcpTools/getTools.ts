import { NextAPI } from '@/service/middleware/entry';
import { createProxyClientAbortGuard } from '@/service/common/proxy';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { assertMCPUrlNotInternal, MCPClient } from '@fastgpt/service/core/app/mcp';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  GetMcpToolsBodySchema,
  GetMcpToolsResponseSchema,
  type GetMcpToolsBodyType,
  type GetMcpToolsResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps<GetMcpToolsBodyType>,
  res: ApiResponseType
): Promise<GetMcpToolsResponseType> {
  await authCert({ req, authToken: true });

  const {
    body: { url, headerSecret }
  } = parseApiInput({
    req,
    bodySchema: GetMcpToolsBodySchema
  });

  await assertMCPUrlNotInternal(url);

  if (res.destroyed || res.writableEnded) {
    return [];
  }

  const abortGuard = createProxyClientAbortGuard(res);

  try {
    const mcpClient = new MCPClient({
      url,
      headers: getSecretValue({
        storeSecret: headerSecret
      })
    });
    const result = await mcpClient.getTools({ signal: abortGuard.signal });
    return GetMcpToolsResponseSchema.parse(result);
  } catch (error) {
    if (abortGuard.isClientAbortError(error)) {
      return [];
    }
    throw error;
  } finally {
    abortGuard.cleanup();
  }
}

export default NextAPI(handler);
