import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatFeedbackManage } from '@/service/support/permission/auth/chatFeedback';
import {
  UpdateFeedbackReadStatusBodySchema,
  UpdateFeedbackReadStatusResponseSchema,
  type UpdateFeedbackReadStatusResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps): Promise<UpdateFeedbackReadStatusResponseType> {
  const { customUid, authProxy, sourceType, sourceId, chatId, dataId, isRead, outLinkAuthData } =
    parseApiInput({
      req,
      bodySchema: UpdateFeedbackReadStatusBodySchema
    }).body;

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
  const chatRepo = injectRepo(ChatRepoToken);
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  await runInTransaction(
    async (tx) => {
      // 统一按父会话行锁串行化同会话并发反馈。
      await chatRepo.lockForFeedbackUpdate({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        tx
      });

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
        tx
      });
    },
    { repos: [ChatItemRepoToken, ChatRepoToken] }
  );

  return UpdateFeedbackReadStatusResponseSchema.parse({ success: true });
}

export default NextAPI(handler);
