import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  beforeUpdateAppFormat,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getAppLatestVersion,
  updateAppPublishedVersion
} from '@fastgpt/service/core/app/version/controller';
import {
  UpdateHttpToolsBodySchema,
  UpdateHttpToolsResponseSchema,
  type UpdateHttpToolsBodyType,
  type UpdateHttpToolsResponseType
} from '@fastgpt/global/openapi/core/app/httpTools/api';
import {
  decodeHttpToolSetNodesFromStorage,
  encodeHttpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  assertHttpBaseCredentialTargetUnchanged,
  isSameToolTargetEndpoint,
  parseSavedHttpToolSetSecretConfig,
  resolveClientHeaderSecret,
  resolveHttpToolOutboundUrl
} from '@fastgpt/service/core/app/tool/secretConfig';

async function handler(
  req: ApiRequestProps<UpdateHttpToolsBodyType>
): Promise<UpdateHttpToolsResponseType> {
  const { appId, baseUrl, apiSchemaStr, toolList, headerSecret, customHeaders } = parseApiInput({
    req,
    bodySchema: UpdateHttpToolsBodySchema
  }).body;

  const { app, teamId, tmbId } = await authApp({
    req,
    authToken: true,
    appId,
    per: ManagePermissionVal
  });

  const hasMaskedParentSecret = Boolean(
    headerSecret && Object.values(headerSecret).some(isMaskedSecretValue)
  );
  const hasMaskedChildSecret = toolList.some(
    (tool) => tool.headerSecret && Object.values(tool.headerSecret).some(isMaskedSecretValue)
  );
  const resolvedSavedToolSet =
    hasMaskedParentSecret || hasMaskedChildSecret
      ? await getAppLatestVersion(app._id, app).then((version) => {
          const decodedNodes = decodeHttpToolSetNodesFromStorage(version.nodes);
          return parseSavedHttpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.httpToolSet);
        })
      : undefined;
  const savedBaseUrl = resolvedSavedToolSet?.baseUrl ?? '';
  const savedParentHeaderSecret = resolvedSavedToolSet?.headerSecret;
  const savedToolList = resolvedSavedToolSet?.toolList ?? [];

  const { resolved: hydratedHeaderSecret, usedStoredSecret: parentUsedStored } =
    resolveClientHeaderSecret({
      headerSecret,
      previousHeaderSecret: savedParentHeaderSecret,
      onUnresolvedMask: 'clear'
    });
  if (parentUsedStored && savedBaseUrl.trim() !== '') {
    assertHttpBaseCredentialTargetUnchanged({
      savedBaseUrl,
      targetBaseUrl: baseUrl
    });
  }
  const formatedHeaderAuth = storeSecretValue(hydratedHeaderSecret);

  const formattedToolList = toolList.map((tool) => {
    if (!tool.headerSecret) {
      return {
        ...tool,
        headerSecret: undefined
      };
    }
    const prevTool =
      savedToolList.find(
        (item) =>
          item.name === tool.name &&
          item.method !== undefined &&
          item.method.toUpperCase() === tool.method.toUpperCase() &&
          item.path === tool.path
      ) ?? savedToolList.find((item) => item.name === tool.name);
    const { resolved: hydratedChildSecret, usedStoredSecret: childUsedStored } =
      resolveClientHeaderSecret({
        headerSecret: tool.headerSecret,
        previousHeaderSecret: prevTool?.headerSecret,
        onUnresolvedMask: 'clear'
      });
    if (childUsedStored && prevTool?.path) {
      const savedOutbound = resolveHttpToolOutboundUrl({
        baseUrl: savedBaseUrl,
        toolPath: prevTool.path
      });
      const nextOutbound = resolveHttpToolOutboundUrl({
        baseUrl: baseUrl ?? '',
        toolPath: tool.path
      });
      if (!isSameToolTargetEndpoint({ savedUrl: savedOutbound, targetUrl: nextOutbound })) {
        throw new UserConfigError(
          'Target URL changed; please re-enter credentials instead of reusing saved secrets'
        );
      }
    }
    return {
      ...tool,
      headerSecret: storeSecretValue(hydratedChildSecret)
    };
  });

  const toolSetRuntimeNode = getHTTPToolSetRuntimeNode({
    name: app.name,
    avatar: app.avatar ?? undefined,
    baseUrl,
    apiSchemaStr,
    toolList: formattedToolList,
    headerSecret: formatedHeaderAuth,
    customHeaders
  });
  const storageNodes = encodeHttpToolSetNodesForStorage([toolSetRuntimeNode]);
  await beforeUpdateAppFormat({ nodes: [toolSetRuntimeNode], teamId, tmbId });

  await runInTransaction(
    async (tx) => {
      await updateAppPublishedVersion({
        appId,
        nodes: storageNodes,
        resources: [],
        tx
      });
    },
    { repos: [AppRepoToken, AppVersionRepoToken] }
  );
  updateParentFoldersUpdateTime({
    parentId: app.parentId
  });

  return UpdateHttpToolsResponseSchema.parse(undefined);
}

export default NextAPI(handler);
