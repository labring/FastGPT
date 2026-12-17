import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatFeedbackManage } from '@/service/support/permission/auth/chatFeedback';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  AdminUpdateFeedbackBodySchema,
  AdminUpdateFeedbackResponseSchema,
  type AdminUpdateFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';

async function handler(req: ApiRequestProps): Promise<AdminUpdateFeedbackResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    dataId,
    datasetId,
    collectionId,
    feedbackDataId,
    q,
    a,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: AdminUpdateFeedbackBodySchema
  }).body;

  const authRes = await authChatFeedbackManage({
    customUid,
    authProxy,
    req,
    allowWrite: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  const resolvedSourceId = authRes.sourceId;

  // 同一轮 Human/AI 共用 dataId，管理反馈只属于 AI 消息（由仓储方法固定限定 AI）。
  await injectRepo(ChatItemRepoToken).updateAdminFeedback({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    dataId,
    adminFeedback: {
      datasetId,
      collectionId: collectionId ?? '',
      feedbackDataId,
      q,
      ...(a !== undefined ? { a } : {})
    }
  });

  return AdminUpdateFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
