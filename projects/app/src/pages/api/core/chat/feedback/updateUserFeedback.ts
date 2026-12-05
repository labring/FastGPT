import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  UpdateUserFeedbackBodySchema,
  UpdateUserFeedbackResponseSchema,
  type UpdateUserFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { buildChatSourceQuery } from '@fastgpt/service/core/chat/source';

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
  const chatSourceQuery = buildChatSourceQuery({ sourceType, sourceId: resolvedSourceId });

  const chatItem = await MongoChatItem.findOne({
    ...chatSourceQuery,
    chatId,
    dataId,
    obj: ChatRoleEnum.AI
  });
  if (!chatItem) {
    return Promise.reject('Chat item not found');
  }

  await mongoSessionRun(async (session) => {
    // Update ChatItem feedback
    const unsetFields: Record<string, ''> = {
      ...(userBadFeedback === undefined && { userBadFeedback: '' }),
      ...(userGoodFeedback === undefined && { userGoodFeedback: '' })
    };
    const setFields = {
      ...(userBadFeedback !== undefined && { userBadFeedback }),
      ...(userGoodFeedback !== undefined && { userGoodFeedback })
    };

    const updateQuery: { $unset?: typeof unsetFields; $set?: typeof setFields } = {};
    if (Object.keys(unsetFields).length > 0) {
      updateQuery.$unset = unsetFields;
    }
    if (Object.keys(setFields).length > 0) {
      updateQuery.$set = setFields;
    }

    if (Object.keys(updateQuery).length > 0) {
      await MongoChatItem.updateOne(
        { ...chatSourceQuery, chatId, dataId, obj: ChatRoleEnum.AI },
        updateQuery,
        { session }
      );
    }

    // Update Chat table feedback statistics (redundant fields for performance)
    await updateChatFeedbackCount({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      session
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
  });

  return UpdateUserFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
