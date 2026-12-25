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
  getAppLatestVersion,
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
import { isMaskedSecretValue } from '@fastgpt/global/common/secret/utils';
import {
  assertMcpCredentialTargetUnchanged,
  parseSavedMcpToolSetSecretConfig,
  resolveClientHeaderSecret
} from '@fastgpt/service/core/app/tool/secretConfig';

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

  const hasMaskedHeaderSecret = Boolean(
    headerSecret && Object.values(headerSecret).some(isMaskedSecretValue)
  );
  const savedToolSet = hasMaskedHeaderSecret
    ? await getAppLatestVersion(app._id, app).then((version) => {
        const decodedNodes = decodeMcpToolSetNodesFromStorage(version.nodes);
        return parseSavedMcpToolSetSecretConfig(decodedNodes[0]?.toolConfig?.mcpToolSet);
      })
    : undefined;
  const { resolved: hydratedHeaderSecret, usedStoredSecret } = resolveClientHeaderSecret({
    headerSecret,
    previousHeaderSecret: savedToolSet?.headerSecret,
    onUnresolvedMask: 'clear'
  });
  if (usedStoredSecret && savedToolSet?.url.trim()) {
    assertMcpCredentialTargetUnchanged({
      savedUrl: savedToolSet.url,
      targetUrl: url
    });
  }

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

  return UpdateMcpToolsResponseSchema.parse(undefined);
}

export default NextAPI(handler);
