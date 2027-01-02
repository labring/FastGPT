import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { assertMCPUrlNotInternal, MCPClient } from '@fastgpt/service/core/app/mcp';
import { getSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  RunMcpToolBodySchema,
  RunMcpToolResponseSchema,
  type RunMcpToolBodyType,
  type RunMcpToolResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps<RunMcpToolBodyType>,
  res: ApiResponseType
): Promise<RunMcpToolResponseType> {
  await authCert({ req, authToken: true });

  const {
    body: { url, toolName, headerSecret, params }
  } = parseApiInput({
    req,
    bodySchema: RunMcpToolBodySchema
  });

  await assertMCPUrlNotInternal(url);

  if (res.destroyed || res.writableEnded) {
    return undefined;
  }

  const abortController = new AbortController();
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.once('close', onResponseClose);

  const mcpClient = new MCPClient({
    url,
    headers: getSecretValue({
      storeSecret: headerSecret
    })
  });

  try {
    return RunMcpToolResponseSchema.parse(
      await mcpClient.toolCall({ toolName, params, signal: abortController.signal })
    );
  } catch (error) {
    if (abortController.signal.aborted) {
      return undefined;
    }
    throw error;
  } finally {
    res.off('close', onResponseClose);
  }
}

export default NextAPI(handler);
