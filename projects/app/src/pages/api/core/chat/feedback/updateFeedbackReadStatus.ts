import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import {
  UpdateFeedbackReadStatusBodySchema,
  UpdateFeedbackReadStatusResponseSchema,
  type UpdateFeedbackReadStatusResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<UpdateFeedbackReadStatusResponseType> {
  const { customUid, authProxy, sourceType, sourceId, chatId, dataId, isRead, outLinkAuthData } =
    parseApiInput({
      req,
      bodySchema: UpdateFeedbackReadStatusBodySchema
    }).body;

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData
  });
  const resolvedSourceId = authRes.sourceId;
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  await mongoSessionRun(async (session) => {
    const tx = bridgeClientSessionToDbSession(session, 'main');
    await chatItemRepo.updateFeedbackReadStatus({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      dataId,
      isRead,
      tx
    });

    // Update Chat table feedback statistics to refresh unread feedback flags
    await updateChatFeedbackCount({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      session
    });
  });

  return UpdateFeedbackReadStatusResponseSchema.parse({ success: true });
}

export default NextAPI(handler);
