import type { NextApiResponse } from 'next';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { DelChatHistorySchema } from '@fastgpt/global/openapi/core/chat/history/api';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { buildChatHistoryMatch } from '@/service/core/chat/history';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ReadPermissionVal, WritePermissionVal } from '@fastgpt/global/support/permission/constant';

/* delete single chat history (soft delete) */
export async function handler(req: ApiRequestProps, _res: NextApiResponse) {
  const { query } = parseApiInput({ req, querySchema: DelChatHistorySchema });
  const { customUid, authProxy, sourceType, sourceId, chatId, outLinkAuthData } = query;

  const per = sourceType === ChatSourceTypeEnum.skillEdit ? WritePermissionVal : ReadPermissionVal;
  const match = await buildChatHistoryMatch({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    chatId,
    outLinkAuthData,
    per
  });
  if (!match) return Promise.reject(ChatErrEnum.unAuthChat);

  const resolvedSourceType =
    'sourceType' in match && match.sourceType ? match.sourceType : ChatSourceTypeEnum.app;
  const resolvedSourceId = match.appId;

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      const result = await MongoChat.updateOne(
        {
          ...match,
          chatId
        },
        {
          $set: {
            deleteTime: new Date()
          }
        },
        { session }
      );
      // 仅对实际命中的会话清理断点，防止越权或不存在的 chatId 误删其他记录的断点。
      if (result.matchedCount > 0) {
        await workflowCheckpointService.deleteByChat({
          sourceType: resolvedSourceType,
          sourceId: resolvedSourceId,
          chatId,
          tx
        });
      }
    },
    { dialect: 'mongo' }
  );

  return;
}

export default NextAPI(handler);
