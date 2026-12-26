import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { runHTTPTool } from '@fastgpt/service/core/app/http';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  RunHttpToolBodySchema,
  RunHttpToolResponseSchema,
  type RunHttpToolBodyType,
  type RunHttpToolResponseType
} from '@fastgpt/global/openapi/core/app/httpTools/api';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { decodeHttpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  parseSavedHttpToolSetSecretConfig,
  resolveHttpToolRunHeaderSecret
} from '@fastgpt/service/core/app/tool/toolSetSecrets';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';

async function handler(
  req: ApiRequestProps<RunHttpToolBodyType>
): Promise<RunHttpToolResponseType> {
  await authCert({ req, authToken: true });

  const {
    appId,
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

  const effectiveHeaderSecret = await resolveHttpToolRunHeaderSecret({
    headerSecret,
    appId,
    toolName,
    apiSchemaStr,
    params,
    baseUrl,
    toolPath,
    method,
    loadSavedToolSet: async (targetAppId) => {
      const { app } = await authApp({
        req,
        authToken: true,
        appId: targetAppId,
        per: WritePermissionVal
      });
      if (app.type !== AppTypeEnum.httpToolSet) {
        throw new UserConfigError(
          'Saved headerSecret can only be resolved from an HTTP toolset app'
        );
      }
      const latestVersion = await getAppLatestVersion(app._id, app);
      const decodedNodes = decodeHttpToolSetNodesFromStorage(latestVersion.nodes);
      return parseSavedHttpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.httpToolSet);
    }
  });

  return RunHttpToolResponseSchema.parse(
    await runHTTPTool({
      apiSchemaStr,
      baseUrl,
      toolPath,
      method,
      params,
      headerSecret: effectiveHeaderSecret,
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
