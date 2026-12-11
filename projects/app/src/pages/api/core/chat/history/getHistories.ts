import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { getChatGenerationStatuses } from '@fastgpt/service/core/chat/generationLease';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { buildChatTargetResponse } from '@fastgpt/global/openapi/core/chat/api';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { NextAPI } from '@/service/middleware/entry';
import { type ApiRequestProps } from '@fastgpt/next/type';
import {
  GetHistoriesBodySchema,
  GetHistoriesResponseSchema,
  type GetHistoriesResponseType
} from '@fastgpt/global/openapi/core/chat/history/api';
import { parsePaginationRequest } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { buildChatHistoryListMatch } from '@/service/core/chat/history';

/* get chat histories list */
export async function handler(req: ApiRequestProps): Promise<GetHistoriesResponseType> {
  const {
    customUid,
    authProxy,
    sourceType,
    sourceId,
    outLinkAuthData,
    source,
    startCreateTime,
    endCreateTime,
    startUpdateTime,
    endUpdateTime
  } = parseApiInput({ req, bodySchema: GetHistoriesBodySchema }).body;
  const { offset, pageSize } = parsePaginationRequest(req);

  const match = await buildChatHistoryListMatch({
    customUid,
    authProxy,
    req,
    sourceType,
    sourceId,
    outLinkAuthData,
    source
  });

  if (!match) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const { list: data, total } = await injectRepo(ChatRepoToken).listHistoryPage({
    scope: match,
    ...(startCreateTime ? { startCreateTime: new Date(startCreateTime) } : {}),
    ...(endCreateTime ? { endCreateTime: new Date(endCreateTime) } : {}),
    ...(startUpdateTime ? { startUpdateTime: new Date(startUpdateTime) } : {}),
    ...(endUpdateTime ? { endUpdateTime: new Date(endUpdateTime) } : {}),
    offset,
    limit: pageSize
  });

  // 只查询权限过滤后的会话，一次 MGET 为列表和轮询补充实时运行状态。
  const generationStatuses = await getChatGenerationStatuses({
    sourceType: sourceType ?? ChatSourceTypeEnum.app,
    sourceId: match.sourceId,
    chatIds: data.map((item) => item.chatId)
  });

  return GetHistoriesResponseSchema.parse({
    list: data.map((item) => ({
      chatId: item.chatId,
      updateTime: item.updateTime,
      ...buildChatTargetResponse({
        sourceType: sourceType ?? ChatSourceTypeEnum.app,
        sourceId: item.sourceId
      }),
      customTitle: item.customTitle,
      title: item.title,
      top: item.top,
      chatGenerateStatus: generationStatuses.get(item.chatId) ?? ChatGenerateStatusEnum.done,
      hasBeenRead: item.hasBeenRead
    })),
    total
  });
}

export default NextAPI(handler);
