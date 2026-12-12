import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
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
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  const chatItem = await chatItemRepo.findAiUserFeedbackByDataId({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    dataId
  });
  if (!chatItem) {
    return Promise.reject('Chat item not found');
  }

  await runInTransaction(
    async (tx) => {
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

      // Update ChatLog table statistics (data analytics table)
      if (sourceType === ChatSourceTypeEnum.app && chatItem.obj === ChatRoleEnum.AI) {
        const goodFeedbackDelta = (() => {
          if (!userGoodFeedback && chatItem.userGoodFeedback) {
            return -1;
          } else if (userGoodFeedback && !chatItem.userGoodFeedback) {
            return 1;
          }
          return 0;
        })();

        const badFeedbackDelta = (() => {
          if (!userBadFeedback && chatItem.userBadFeedback) {
            return -1;
          } else if (userBadFeedback && !chatItem.userBadFeedback) {
            return 1;
          }
          return 0;
        })();

        if (goodFeedbackDelta !== 0 || badFeedbackDelta !== 0) {
          await injectRepo(AppChatLogRepoToken).incrementLatestFeedback({
            data: {
              teamId: String(authRes.teamId),
              appId: String(resolvedSourceId),
              chatId,
              goodFeedbackDelta,
              badFeedbackDelta
            }
          });
        }
      }
    },
    { dialect: 'mongo', timeoutScope: 'commit' }
  );

  return UpdateUserFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
