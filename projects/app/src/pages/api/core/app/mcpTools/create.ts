import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { onCreateApp } from '../create';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { storeSecretValue } from '@fastgpt/service/common/secret/utils';
import { hasClientSecretCipher } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  CreateMcpToolsBodySchema,
  type CreateMcpToolsBodyType
} from '@fastgpt/global/openapi/core/app/mcpTools/api';
import {
  CreateAppResponseSchema,
  type CreateAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { assertMCPUrlNotInternal } from '@fastgpt/service/core/app/mcp';
import { encodeMcpToolSetNodesForStorage } from '@fastgpt/service/core/app/jsonSchemaStorage';

async function handler(
  req: ApiRequestProps<CreateMcpToolsBodyType>
): Promise<CreateAppResponseType> {
  const {
    name,
    avatar,
    toolList,
    url,
    headerSecret = {},
    parentId,
    inheritPermission
  } = parseApiInput({
    req,
    bodySchema: CreateMcpToolsBodySchema
  }).body;

  const { teamId, tmbId } = parentId
    ? await authApp({ req, appId: parentId, per: WritePermissionVal, authToken: true })
    : await authUserPer({ req, authToken: true, per: TeamAppCreatePermissionVal });

  await assertMCPUrlNotInternal(url);

  if (hasClientSecretCipher(headerSecret)) {
    throw new UserConfigError('新建 MCP 工具集时不允许提交密文凭据，请重新填写密钥');
  }

  const formatedHeaderAuth = storeSecretValue(headerSecret);

  const toolSetRuntimeNode = getMCPToolSetRuntimeNode({
    url,
    toolList,
    name,
    avatar: avatar ?? undefined,
    headerSecret: formatedHeaderAuth
  });
  const mcpToolsId = await onCreateApp({
    name,
    avatar: avatar ?? undefined,
    parentId,
    teamId,
    tmbId,
    type: AppTypeEnum.mcpToolSet,
    nodes: [toolSetRuntimeNode],
    storageNodes: encodeMcpToolSetNodesForStorage([toolSetRuntimeNode]),
    inheritPermission
  });

  pushTrack.createApp({
    type: AppTypeEnum.mcpToolSet,
    appId: mcpToolsId,
    teamId,
    tmbId
  });

  return CreateAppResponseSchema.parse(mcpToolsId);
}

export default NextAPI(handler);
