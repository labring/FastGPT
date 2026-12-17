import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { authChatFeedbackManage } from '@/service/support/permission/auth/chatFeedback';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  AdminUpdateFeedbackBodySchema,
  AdminUpdateFeedbackResponseSchema,
  type AdminUpdateFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';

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

  await MongoChatItem.updateOne(
    {
      ...buildChatSourceQuery({ sourceType, sourceId: resolvedSourceId }),
      chatId,
      dataId,
      // 同一轮 Human/AI 共用 dataId，管理反馈只属于 AI 消息。
      obj: ChatRoleEnum.AI
    },
    {
      adminFeedback: {
        datasetId,
        collectionId: collectionId ?? '',
        feedbackDataId,
        q,
        a
      }
    }
  );

  return AdminUpdateFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
