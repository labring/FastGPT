import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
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
import {
  parseSavedHttpToolSetSecretConfig,
  resolveHttpToolUpdateSecrets
} from '@fastgpt/service/core/app/tool/toolSetSecrets';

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

  const { headerSecret: formatedHeaderAuth, toolList: formattedToolList } =
    await resolveHttpToolUpdateSecrets({
      baseUrl,
      headerSecret,
      toolList,
      loadSavedToolSet: async () => {
        const version = await getAppLatestVersion(app._id, app);
        const decodedNodes = decodeHttpToolSetNodesFromStorage(version.nodes);
        return parseSavedHttpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.httpToolSet);
      }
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
