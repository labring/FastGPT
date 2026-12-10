import type { NextApiResponse } from 'next';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { ClearChatHistoriesSchema } from '@fastgpt/global/openapi/core/chat/history/api';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { buildClearChatHistoriesMatch } from '@/service/core/chat/history';

/* clear all chat histories of an app */
export async function handler(req: ApiRequestProps, _res: NextApiResponse) {
  const { query } = parseApiInput({ req, querySchema: ClearChatHistoriesSchema });
  const { customUid, authProxy, sourceType, sourceId, outLinkAuthData } = query;

  const match = await buildClearChatHistoriesMatch({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    outLinkAuthData
  });
  if (!match) return Promise.reject(ChatErrEnum.unAuthChat);

  const list = await MongoChat.find({ ...match, deleteTime: null }, 'chatId').lean();
  const chatIds = list.map((item) => item.chatId);
  if (chatIds.length === 0) return;

  const resolvedSourceType =
    'sourceType' in match && match.sourceType ? match.sourceType : ChatSourceTypeEnum.app;
  const resolvedSourceId = match.appId;

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      await MongoChat.updateMany(
        {
          ...match,
          chatId: { $in: chatIds }
        },
        {
          $set: {
            deleteTime: new Date()
          }
        },
        { session }
      );
      await workflowCheckpointService.deleteByChats({
        sourceType: resolvedSourceType,
        sourceId: resolvedSourceId,
        chatIds,
        tx
      });
    },
    { dialect: 'mongo' }
  );
}

export default NextAPI(handler);
