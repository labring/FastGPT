import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  isTargetOriginUnchanged,
  mergeBoundHeaderSecret
} from '@fastgpt/service/core/app/tool/secretBinding';
import { hasClientSecretCipher } from '@fastgpt/global/common/secret/utils';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  beforeUpdateAppFormat,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getAppDraftWorkflow,
  updateAppPublishedVersion
} from '@fastgpt/service/core/app/version/controller';
import {
  UpdateHttpToolsBodySchema,
  UpdateHttpToolsResponseSchema,
  type UpdateHttpToolsBodyType,
  type UpdateHttpToolsResponseType
} from '@fastgpt/global/openapi/core/app/httpTools/api';
import { encodeHttpToolSetNodesForStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';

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

  const needsHydration =
    hasClientSecretCipher(headerSecret) ||
    toolList.some((tool) => hasClientSecretCipher(tool.headerSecret));
  const prevHttpRaw = needsHydration
    ? (await getAppDraftWorkflow(app._id, app)).nodes.find((node) =>
        Boolean(node.toolConfig?.httpToolSet)
      )?.toolConfig?.httpToolSet
    : undefined;
  const prevHttp = prevHttpRaw && !('toolId' in prevHttpRaw) ? prevHttpRaw : undefined;

  const resolvedHeaderSecret = hasClientSecretCipher(headerSecret)
    ? mergeBoundHeaderSecret({
        incoming: headerSecret,
        stored: prevHttp?.headerSecret,
        targetMatched: Boolean(
          prevHttp &&
          isTargetOriginUnchanged(
            { kind: 'http', baseUrl: prevHttp.baseUrl },
            { kind: 'http', baseUrl }
          )
        ),
        onUnmatchedCipher: 'reject'
      })
    : headerSecret;

  const formatedHeaderAuth = storeSecretValue(resolvedHeaderSecret);

  const formattedToolList = toolList.map((tool) => {
    const resolvedToolSecret = hasClientSecretCipher(tool.headerSecret)
      ? (() => {
          const prevTool = prevHttp?.toolList?.find((item) => item.name === tool.name);
          const prevToolSecret =
            prevTool && 'headerSecret' in prevTool ? prevTool.headerSecret : undefined;
          const prevToolPath =
            prevTool && 'path' in prevTool && typeof prevTool.path === 'string'
              ? prevTool.path
              : undefined;
          return mergeBoundHeaderSecret({
            incoming: tool.headerSecret,
            stored: prevToolSecret,
            targetMatched: Boolean(
              prevHttp &&
              prevTool &&
              isTargetOriginUnchanged(
                {
                  kind: 'http',
                  baseUrl: prevHttp.baseUrl,
                  toolPath: prevToolPath
                },
                { kind: 'http', baseUrl, toolPath: tool.path }
              )
            ),
            onUnmatchedCipher: 'reject'
          });
        })()
      : tool.headerSecret;

    return {
      ...tool,
      headerSecret: resolvedToolSecret ? storeSecretValue(resolvedToolSecret) : undefined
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
    { repos: [AppRepoToken, AppVersionRepoToken], timeoutScope: 'commit' }
  );
  updateParentFoldersUpdateTime({
    parentId: app.parentId
  });

  return UpdateHttpToolsResponseSchema.parse(undefined);
}

export default NextAPI(handler);
