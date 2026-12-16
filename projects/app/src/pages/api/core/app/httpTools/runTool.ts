import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { runHTTPTool } from '@fastgpt/service/core/app/http';
import { resolveToolTestHeaderSecret } from '@fastgpt/service/core/app/tool/secretBinding';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  RunHttpToolBodySchema,
  RunHttpToolResponseSchema,
  type RunHttpToolBodyType,
  type RunHttpToolResponseType
} from '@fastgpt/global/openapi/core/app/httpTools/api';

async function handler(
  req: ApiRequestProps<RunHttpToolBodyType>
): Promise<RunHttpToolResponseType> {
  await authCert({ req, authToken: true });

  const {
    appId,
    nodeId,
    toolName,
    apiSchemaStr,
    params,
    baseUrl,
    toolPath,
    method = 'POST',
    customHeaders,
    headerSecret,
    staticParams,
    staticHeaders,
    staticBody
  } = parseApiInput({
    req,
    bodySchema: RunHttpToolBodySchema
  }).body;

  const resolvedHeaderSecret = await resolveToolTestHeaderSecret({
    kind: 'http',
    loadStoredNodes: appId
      ? async () => {
          const { app } = await authApp({
            req,
            authToken: true,
            appId,
            per: WritePermissionVal
          });
          return (await getAppDraftWorkflow(app._id, app)).nodes;
        }
      : undefined,
    nodeId,
    toolName,
    baseUrl,
    toolPath,
    headerSecret
  });

  return RunHttpToolResponseSchema.parse(
    await runHTTPTool({
      apiSchemaStr,
      baseUrl,
      toolPath,
      method,
      params,
      headerSecret: resolvedHeaderSecret,
      customHeaders: customHeaders
        ? Object.fromEntries(
            Object.entries(customHeaders).map(([key, value]) => [key, String(value)])
          )
        : undefined,
      staticParams,
      staticHeaders,
      staticBody
    })
  );
}

export default NextAPI(handler);
