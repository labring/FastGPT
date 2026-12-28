import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import { ChatBatchDeleteBodySchema } from '@fastgpt/global/openapi/core/chat/history/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ReadPermissionVal, WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { deleteChatResourcesBySource } from '@fastgpt/service/core/chat/delete';

const getBatchDeletePermission = (sourceType: ChatSourceTypeEnum) => {
  if (sourceType === ChatSourceTypeEnum.app) {
    return ReadPermissionVal;
  }

  if (sourceType === ChatSourceTypeEnum.skillEdit) {
    return WritePermissionVal;
  }

  if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
    return AppReadChatLogPerVal;
  }

  if (sourceType === ChatSourceTypeEnum.workflowBuilder) {
    return WritePermissionVal;
  }

  const exhaustiveCheck: never = sourceType;
  throw new Error(`Unsupported chat source type: ${exhaustiveCheck}`);
};

/** 物理删除选中的会话，应用 Key 的会话管理范围由绑定应用决定。 */
async function handler(req: ApiRequestProps) {
  const { sourceType, sourceId, chatIds } = parseApiInput({
    req,
    bodySchema: ChatBatchDeleteBodySchema
  }).body;

  const authResult = await authChatTargetCrud({
    req,
    authToken: true,
    authApiKey: true,
    sourceType,
    sourceId,
    per: getBatchDeletePermission(sourceType)
  });

  // 普通应用先解析绑定范围。只有应用 Key 可独立管理会话，成员仍须具备日志权限。
  if (
    sourceType === ChatSourceTypeEnum.app &&
    authResult.apiKeyType !== ApiKeyTypeEnum.app &&
    !authResult.app?.permission?.hasReadChatLogPer
  ) {
    throw AppErrEnum.unAuthApp;
  }

  await deleteChatResourcesBySource({
    sourceType: authResult.sourceType,
    sourceId: authResult.sourceId,
    chatIds,
    scope: authResult.scope
  });

  return;
}

export default NextAPI(handler);
