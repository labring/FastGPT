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
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { decodeHttpToolSetNodesFromStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  isSameToolTargetEndpoint,
  isTargetUrlWithinBaseUrl,
  parseSavedHttpToolSetSecretConfig,
  resolveClientHeaderSecret,
  resolveHttpToolOutboundUrl
} from '@fastgpt/service/core/app/tool/secretConfig';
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

  const hasMaskedHeaderSecret = Boolean(
    headerSecret && Object.values(headerSecret).some(isMaskedSecretValue)
  );

  // 客户端仅允许提交明文或脱敏占位；复用已保存密文时须鉴权并查库回填，且绑定原始目标地址。
  const effectiveHeaderSecret = await (async () => {
    if (!headerSecret) return undefined;
    if (!hasMaskedHeaderSecret) {
      return resolveClientHeaderSecret({
        headerSecret,
        onUnresolvedMask: 'throw'
      }).resolved;
    }

    if (!appId) {
      throw new UserConfigError('appId is required when reusing saved headerSecret');
    }

    const { app } = await authApp({
      req,
      authToken: true,
      appId,
      per: WritePermissionVal
    });
    if (app.type !== AppTypeEnum.httpToolSet) {
      throw new UserConfigError('Saved headerSecret can only be resolved from an HTTP toolset app');
    }

    const latestVersion = await getAppLatestVersion(app._id, app);
    const decodedNodes = decodeHttpToolSetNodesFromStorage(latestVersion.nodes);
    const savedToolSet = parseSavedHttpToolSetSecretConfig(
      decodedNodes[0]?.toolConfig?.httpToolSet
    );
    if (!savedToolSet) {
      throw new UserConfigError('Saved HTTP toolset configuration not found');
    }

    const savedBaseUrl = savedToolSet.baseUrl;
    const matchedTool = savedToolSet.toolList.find((item) => {
      if (toolName && item.name === toolName) return true;
      return (
        item.path === toolPath &&
        item.method !== undefined &&
        item.method.toUpperCase() === method.toUpperCase()
      );
    });

    const childHeaderSecret = matchedTool?.headerSecret;
    const parentHeaderSecret = savedToolSet.headerSecret;
    const usingChildSecret = Boolean(
      childHeaderSecret && Object.keys(childHeaderSecret).length > 0
    );
    const previousHeaderSecret = usingChildSecret ? childHeaderSecret : parentHeaderSecret;

    const { resolved, usedStoredSecret } = resolveClientHeaderSecret({
      headerSecret,
      previousHeaderSecret,
      onUnresolvedMask: 'throw'
    });

    if (usedStoredSecret) {
      const targetOutbound = resolveHttpToolOutboundUrl({ baseUrl, toolPath });
      const matchedSavedOutbound = matchedTool?.path
        ? resolveHttpToolOutboundUrl({ baseUrl: savedBaseUrl, toolPath: matchedTool.path })
        : undefined;
      const targetAuthorized = usingChildSecret
        ? isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound })
        : savedBaseUrl.trim()
          ? isTargetUrlWithinBaseUrl({ savedBaseUrl, targetUrl: targetOutbound })
          : isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound });

      if (!targetAuthorized) {
        throw new UserConfigError(
          'Target URL changed; please re-enter credentials instead of reusing saved secrets'
        );
      }
    }

    return resolved;
  })();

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
