import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatFeedbackManage } from '@/service/support/permission/auth/chatFeedback';
import {
  GetFeedbackRecordIdsBodySchema,
  GetFeedbackRecordIdsResponseSchema,
  type GetFeedbackRecordIdsResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<GetFeedbackRecordIdsResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    feedbackType,
    unreadOnly,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: GetFeedbackRecordIdsBodySchema
  }).body;

  if (!chatId) {
    return {
      total: 0,
      dataIds: []
    };
  }

  // Auth check
  const authRes = await authChatFeedbackManage({
    customUid,
    authProxy,
    req,
    allowWrite: false,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  const resolvedSourceId = authRes.sourceId;

  const { total, dataIds } = await injectRepo(ChatItemRepoToken).listFeedbackDataIds({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    feedbackType,
    unreadOnly
  });

  return GetFeedbackRecordIdsResponseSchema.parse({
    total,
    dataIds
  });
}

export default NextAPI(handler);
