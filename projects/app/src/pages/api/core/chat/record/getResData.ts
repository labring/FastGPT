import type { NextApiResponse } from 'next';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { type ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  filterPublicNodeResponseData,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { GetResDataQuerySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { translateWorkflowNodeResponses } from '@fastgpt/service/core/workflow/responseI18n';

export async function handler(
  req: ApiRequestProps,
  res?: NextApiResponse
): Promise<ChatHistoryItemResType[]> {
  const { customUid, authProxy, sourceType, sourceId, chatId, dataId, outLinkAuthData } =
    parseApiInput({
      req,
      querySchema: GetResDataQuerySchema
    }).query;
  if (!chatId || !dataId) {
    return [];
  }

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

  const chatData = await injectRepo(ChatItemRepoToken).findAiInlineResponseByDataId({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    dataId
  });

  if (chatData?.obj !== ChatRoleEnum.AI) {
    return [];
  }

  // 新数据优先从独立表拼详情；旧数据如果只有 chat_items.responseData，则作为 fallback 返回。
  const hasInlineResponseData = Object.prototype.hasOwnProperty.call(chatData, 'responseData');
  const flowResponses = await getChatItemResponseData({
    sourceType,
    sourceId: resolvedSourceId,
    chatId,
    chatItemDataId: dataId,
    fallbackResponseData: hasInlineResponseData
      ? (chatData.responseData as ChatHistoryItemResType[] | null | undefined) || []
      : undefined
  });
  const responseData = outLinkAuthData?.shareId
    ? filterPublicNodeResponseData({
        responseDetail: authRes.showCite,
        nodeRespones: flowResponses
      })
    : authRes.canWrite === false
      ? stripModerationRecordsFromNodeResponses(flowResponses)
      : flowResponses;

  return translateWorkflowNodeResponses(responseData, res);
}

export default NextAPI(handler);
