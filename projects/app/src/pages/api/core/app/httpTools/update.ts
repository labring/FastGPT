import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  formatAppWorkflowSecretsForStorage,
  updateParentFoldersUpdateTime
} from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getAppPublishedWorkflow,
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

  const { app } = await authApp({
    req,
    authToken: true,
    appId,
    per: ManagePermissionVal
  });

  await runInTransaction(
    async (tx) => {
      // 在同一事务快照内读取并回填脱敏凭据，确保并发更新与事务重试不会写回旧值（DAL §4.1 I2）。
      const { headerSecret: formatedHeaderAuth, toolList: formattedToolList } =
        await resolveHttpToolUpdateSecrets({
          baseUrl,
          apiSchemaStr,
          headerSecret,
          toolList,
          loadSavedToolSet: async () => {
            const version = await getAppPublishedWorkflow({ appId: app._id, app, tx });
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
      formatAppWorkflowSecretsForStorage({ nodes: [toolSetRuntimeNode] });
      const storageNodes = encodeHttpToolSetNodesForStorage([toolSetRuntimeNode]);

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
