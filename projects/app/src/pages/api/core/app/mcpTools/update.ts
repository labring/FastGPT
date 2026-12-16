import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';

import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import {
  isTargetOriginUnchanged,
  mergeBoundHeaderSecret
} from '@fastgpt/service/core/app/tool/secretBinding';
import { hasClientSecretCipher } from '@fastgpt/global/common/secret/utils';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import { updateParentFoldersUpdateTime } from '@fastgpt/service/core/app/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  getAppDraftWorkflow,
  updateAppPublishedVersion
} from '@fastgpt/service/core/app/version/controller';
import {
  UpdateMcpToolsBodySchema,
  UpdateMcpToolsResponseSchema,
  type UpdateMcpToolsBodyType,
  type UpdateMcpToolsResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { assertMCPUrlNotInternal } from '@fastgpt/service/core/app/mcp';
import { encodeMcpToolSetNodesForStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';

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

  let resolvedHeaderSecret = headerSecret;
  if (hasClientSecretCipher(headerSecret)) {
    const draftWorkflow = await getAppDraftWorkflow(app._id, app);
    const prevMcpRaw = draftWorkflow.nodes.find((node) => Boolean(node.toolConfig?.mcpToolSet))
      ?.toolConfig?.mcpToolSet;
    const prevMcp = prevMcpRaw && 'url' in prevMcpRaw ? prevMcpRaw : undefined;
    resolvedHeaderSecret = mergeBoundHeaderSecret({
      incoming: headerSecret,
      stored: prevMcp?.headerSecret,
      targetMatched: Boolean(
        prevMcp && isTargetOriginUnchanged({ kind: 'mcp', url: prevMcp.url }, { kind: 'mcp', url })
      ),
      onUnmatchedCipher: 'reject'
    });
  }

  const formatedHeaderAuth = storeSecretValue(resolvedHeaderSecret);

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
    { repos: [AppRepoToken, AppVersionRepoToken], timeoutScope: 'commit' }
  );
  updateParentFoldersUpdateTime({
    parentId: app.parentId
  });

  return UpdateMcpToolsResponseSchema.parse(undefined);
}

export default NextAPI(handler);
