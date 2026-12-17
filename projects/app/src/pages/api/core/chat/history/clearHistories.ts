import type { NextApiResponse } from 'next';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { chatStepMemoService } from '@fastgpt/service/core/workflow/memo/service';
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

  const chatRepo = injectRepo(ChatRepoToken);
  const chatIds = await chatRepo.listActiveChatIdsByHistoryScope({ scope: match });
  if (chatIds.length === 0) return;

  await runInTransaction(
    async (tx) => {
      await chatRepo.softDeleteByHistoryScope({ scope: match, chatIds, tx });
      await chatCheckpointService.deleteByChats({
        sourceType: match.sourceType,
        sourceId: match.sourceId,
        chatIds,
        tx
      });
      await chatStepMemoService.deleteByChats({
        sourceType: match.sourceType,
        sourceId: match.sourceId,
        chatIds,
        tx
      });
    },
    { repos: [ChatRepoToken, ChatCheckpointRepoToken, ChatStepMemoRepoToken] }
  );
}

export default NextAPI(handler);
