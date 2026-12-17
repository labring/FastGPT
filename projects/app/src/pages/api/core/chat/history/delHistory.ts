import type { NextApiResponse } from 'next';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { chatStepMemoService } from '@fastgpt/service/core/workflow/memo/service';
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

  const chatRepo = injectRepo(ChatRepoToken);

  await runInTransaction(
    async (tx) => {
      const matchedCount = await chatRepo.softDeleteByHistoryScope({
        scope: match,
        chatId,
        tx
      });
      // 仅对实际命中的会话清理断点，防止越权或不存在的 chatId 误删其他记录的断点。
      if (matchedCount > 0) {
        await chatCheckpointService.deleteByChat({
          sourceType: match.sourceType,
          sourceId: match.sourceId,
          chatId,
          tx
        });
        await chatStepMemoService.deleteByChat({
          sourceType: match.sourceType,
          sourceId: match.sourceId,
          chatId,
          tx
        });
      }
    },
    { repos: [ChatRepoToken, ChatCheckpointRepoToken, ChatStepMemoRepoToken] }
  );

  return;
}

export default NextAPI(handler);
