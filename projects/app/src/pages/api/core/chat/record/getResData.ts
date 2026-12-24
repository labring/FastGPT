import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { ChatRoleEnum, GetChatTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { type ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  filterPublicNodeResponseData,
  stripInternalQuoteFieldsFromNodeResponses,
  stripModerationRecordsFromNodeResponses
} from '@fastgpt/global/core/chat/utils';
import { GetResDataQuerySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';

export async function handler(req: ApiRequestProps): Promise<ChatHistoryItemResType[]> {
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

  const isPublicShare =
    Boolean(outLinkAuthData?.shareId) || authRes.authType === GetChatTypeEnum.outLink;
  // 新数据优先从独立表拼详情；旧数据如果只有 chat_items.responseData，则作为 fallback 返回。
  const hasInlineResponseData = Object.prototype.hasOwnProperty.call(chatData, 'responseData');
  const [flowResponses, aiValueItem] = await Promise.all([
    getChatItemResponseData({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      chatItemDataId: dataId,
      fallbackResponseData: hasInlineResponseData
        ? (chatData.responseData as ChatHistoryItemResType[] | null | undefined) || []
        : undefined
    }),
    isPublicShare && authRes.showCite && !authRes.showFullText
      ? injectRepo(ChatItemRepoToken).findByDataId({
          sourceType,
          sourceId: resolvedSourceId,
          chatId,
          dataId,
          obj: ChatRoleEnum.AI,
          includeDeleted: true,
          fields: ['obj', 'value']
        })
      : Promise.resolve(null)
  ]);
  if (isPublicShare) {
    return filterPublicNodeResponseData({
      responseDetail: authRes.showCite,
      showFullText: authRes.showFullText,
      aiResponseValue: aiValueItem?.value ?? [],
      nodeRespones: flowResponses
    });
  }

  const safeFlowResponses = stripInternalQuoteFieldsFromNodeResponses(flowResponses);
  return authRes.canWrite === false
    ? stripModerationRecordsFromNodeResponses(safeFlowResponses)
    : safeFlowResponses;
}

export default NextAPI(handler);
