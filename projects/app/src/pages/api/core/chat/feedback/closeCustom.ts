import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatFeedbackManage } from '@/service/support/permission/auth/chatFeedback';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  CloseCustomFeedbackBodySchema,
  CloseCustomFeedbackResponseSchema,
  type CloseCustomFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';

async function handler(req: ApiRequestProps): Promise<CloseCustomFeedbackResponseType> {
  const { customUid, authProxy, sourceType, sourceId, chatId, dataId, index, outLinkAuthData } =
    parseApiInput({
      req,
      bodySchema: CloseCustomFeedbackBodySchema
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

      // 同一轮 Human/AI 共用 dataId，由仓储方法固定限定 AI 并单次原子移除目标下标元素及空洞。
      await chatItemRepo.removeCustomFeedbackAtIndex({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        dataId,
        index,
        tx
      });

      // Update ChatLog feedback statistics
      await updateChatFeedbackCount({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        tx
      });
    },
    { repos: [ChatItemRepoToken, ChatRepoToken] }
  );

  return CloseCustomFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
