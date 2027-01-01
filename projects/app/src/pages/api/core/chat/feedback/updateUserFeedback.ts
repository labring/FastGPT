import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  UpdateUserFeedbackBodySchema,
  UpdateUserFeedbackResponseSchema,
  type UpdateUserFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';

async function handler(req: ApiRequestProps): Promise<UpdateUserFeedbackResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    chatId,
    dataId,
    userBadFeedback,
    userGoodFeedback,
    outLinkAuthData
  } = parseApiInput({
    req,
    bodySchema: UpdateUserFeedbackBodySchema
  }).body;

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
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
      // 统一按「父会话行锁 → 读旧反馈 → 更新消息 → 聚合统计 → 回写标记」串行化同会话并发反馈。
      await chatRepo.lockForFeedbackUpdate({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        tx
      });

      // 发生写冲突时必须从新事务重新读取，不能重复使用请求开始时的点赞状态。
      const chatItem = await chatItemRepo.findAiUserFeedbackByDataId({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        dataId,
        tx
      });
      if (!chatItem) {
        return Promise.reject(ChatErrEnum.chatItemNotFound);
      }

      // Update ChatItem feedback
      await chatItemRepo.updateUserFeedback({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        dataId,
        userGoodFeedback,
        userBadFeedback,
        tx
      });

      // Update Chat table feedback statistics (redundant fields for performance)
      await updateChatFeedbackCount({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        tx
      });

      // 日志是独立数据源。只有成功提交的那一轮才派发一次实际变化量。
      if (sourceType === ChatSourceTypeEnum.app && chatItem.obj === ChatRoleEnum.AI) {
        const goodFeedbackDelta = Number(!!userGoodFeedback) - Number(!!chatItem.userGoodFeedback);
        const badFeedbackDelta = Number(!!userBadFeedback) - Number(!!chatItem.userBadFeedback);
        if (goodFeedbackDelta === 0 && badFeedbackDelta === 0) return;
        tx.afterCommit(async () => {
          await injectRepo(AppChatLogRepoToken).incrementLatestFeedback({
            data: {
              teamId: String(authRes.teamId),
              appId: String(resolvedSourceId),
              chatId,
              goodFeedbackDelta,
              badFeedbackDelta
            }
          });
        });
      }
    },
    { repos: [ChatItemRepoToken, ChatRepoToken] }
  );

  return UpdateUserFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
