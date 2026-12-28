import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';

import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getAppPublishedWorkflow,
  updateAppPublishedVersion
} from '@fastgpt/service/core/app/version/controller';
import {
  UpdateMcpToolsBodySchema,
  UpdateMcpToolsResponseSchema,
  type UpdateMcpToolsBodyType,
  type UpdateMcpToolsResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { assertMCPUrlNotInternal } from '@fastgpt/service/core/app/mcp';
import {
  decodeMcpToolSetNodesFromStorage,
  encodeMcpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import {
  parseSavedMcpToolSetSecretConfig,
  resolveMcpToolHeaderSecret
} from '@fastgpt/service/core/app/tool/toolSetSecrets';

async function handler(
  req: ApiRequestProps<UpdateMcpToolsBodyType>
): Promise<UpdateMcpToolsResponseType> {
  const {
    body: { appId, url, toolList, headerSecret }
  } = parseApiInput({
    req,
    bodySchema: UpdateMcpToolsBodySchema
  });
  const { app } = await authApp({ req, authToken: true, appId, per: ManagePermissionVal });

  await assertMCPUrlNotInternal(url);

  await runInTransaction(
    async (tx) => {
      // 在同一事务快照内读取并回填脱敏凭据，确保并发更新与事务重试不会写回旧值（DAL §4.1 I2）。
      const hydratedHeaderSecret = await resolveMcpToolHeaderSecret({
        headerSecret,
        appId,
        url,
        onUnresolvedMask: 'throw',
        loadSavedToolSet: async () => {
          const version = await getAppPublishedWorkflow({ appId: app._id, app, tx });
          const decodedNodes = decodeMcpToolSetNodesFromStorage(version.nodes);
          return parseSavedMcpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.mcpToolSet);
        }
      });

      const formatedHeaderAuth = storeSecretValue(hydratedHeaderSecret);

      // create tool set node
      const toolSetRuntimeNode = getMCPToolSetRuntimeNode({
        url,
        toolList,
        headerSecret: formatedHeaderAuth,
        name: app.name,
        avatar: app.avatar ?? undefined
      });
      const storageNodes = encodeMcpToolSetNodesForStorage([toolSetRuntimeNode]);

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

  return UpdateMcpToolsResponseSchema.parse(undefined);
}

export default NextAPI(handler);
