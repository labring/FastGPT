import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import type { CreatePostPresignedUrlResponseType } from '@fastgpt/global/common/file/s3/type';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { PresignDraftChatFilePostUrlSchema } from '@fastgpt/global/openapi/core/chat/file/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { skillDebugFileSelectConfig } from '@fastgpt/global/core/ai/skill/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { createAuthorizedChatFileUploadUrl } from '@/service/core/chat/file/upload';

async function handler(req: ApiRequestProps): Promise<CreatePostPresignedUrlResponseType> {
  const {
    customUid,
    authProxy,
    filename,
    contentType,
    declaredExtension,
    declaredFilename,
    size,
    sourceType,
    sourceId,
    chatId,
    fileSelectConfig
  } = parseApiInput({
    req,
    bodySchema: PresignDraftChatFilePostUrlSchema
  }).body;

  if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const authRes = await authChatTargetCrud({
    allowMissingChat: true,
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: false,
    sourceType,
    sourceId,
    chatId,
    per: WritePermissionVal
  });
  if (!authRes.uid) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  // Skill 编辑调试不存在可自定义的草稿文件选择配置，始终以服务端权威常量为准，避免客户端收窄白名单绕过内置格式内容校验。
  const effectiveFileSelectConfig =
    authRes.sourceType === ChatSourceTypeEnum.skillEdit
      ? skillDebugFileSelectConfig
      : fileSelectConfig;

  return createAuthorizedChatFileUploadUrl({
    sourceType: authRes.sourceType,
    sourceId: authRes.sourceId,
    chatId,
    teamId: authRes.teamId,
    uid: authRes.uid,
    fileSelectConfig: effectiveFileSelectConfig,
    filename,
    contentType,
    declaredExtension,
    declaredFilename,
    size
  });
}

export default NextAPI(handler);
