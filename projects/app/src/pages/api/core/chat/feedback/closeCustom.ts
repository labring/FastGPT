import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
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

  await mongoSessionRun(async (session) => {
    const tx = bridgeClientSessionToDbSession(session, 'main');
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
      session
    });
  });

  return CloseCustomFeedbackResponseSchema.parse(undefined);
}

export default NextAPI(handler);
