import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  OutLinkPluginResDataReadResponseSchema,
  type ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { stripModerationRecordsFromNodeResponses } from '@fastgpt/global/core/chat/utils';
import {
  filterOutLinkPluginNodeResponseData,
  filterPublicNodeResponseData,
  stripInternalQuoteFieldsFromNodeResponses
} from '@fastgpt/service/core/chat/responseProjection';
import { GetResDataQuerySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { sanitizeOutLinkError } from '@fastgpt/service/core/workflow/transport/errors';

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
  const isOutLink =
    authRes.authType === AuthUserTypeEnum.outLink || Boolean(outLinkAuthData?.shareId);
  const guardOutLink = <T>(promise: Promise<T>): Promise<T> =>
    isOutLink
      ? promise.catch((error) => {
          throw sanitizeOutLinkError(error);
        })
      : promise;

  const chatData = await guardOutLink(
    injectRepo(ChatItemRepoToken).findAiInlineResponseByDataId({
      sourceType,
      sourceId: resolvedSourceId,
      chatId,
      dataId
    })
  );

  if (chatData?.obj !== ChatRoleEnum.AI) {
    return [];
  }

  // 新数据优先从独立表拼详情；旧数据如果只有 chat_items.responseData，则作为 fallback 返回。
  const hasInlineResponseData = Object.prototype.hasOwnProperty.call(chatData, 'responseData');
  const [flowResponses, aiValueItem] = await guardOutLink(
    Promise.all([
      getChatItemResponseData({
        sourceType,
        sourceId: resolvedSourceId,
        chatId,
        chatItemDataId: dataId,
        fallbackResponseData: hasInlineResponseData
          ? (chatData.responseData as ChatHistoryItemResType[] | null | undefined) || []
          : undefined
      }),
      isOutLink && authRes.showCite && authRes.showFullText === false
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
    ])
  );
  if (isOutLink) {
    try {
      const appType =
        authRes.sourceType === ChatSourceTypeEnum.app
          ? (authRes.app?.type ??
            (await injectRepo(AppRepoToken).findTypeById({ id: resolvedSourceId })))
          : null;
      if (appType === AppTypeEnum.workflowTool) {
        const filtered = filterOutLinkPluginNodeResponseData({
          nodeResponses: flowResponses,
          responseDetail: authRes.showCite,
          showFullText: authRes.showFullText,
          canDownloadSource: authRes.canDownloadSource,
          ...(authRes.showFullText === false ? { aiResponseValue: aiValueItem?.value ?? [] } : {})
        });
        return OutLinkPluginResDataReadResponseSchema.parse(filtered);
      }
      return filterPublicNodeResponseData({
        responseDetail: authRes.showCite,
        showFullText: authRes.showFullText,
        canDownloadSource: authRes.canDownloadSource,
        ...(authRes.showFullText === false ? { aiResponseValue: aiValueItem?.value ?? [] } : {}),
        isOutLink: true,
        nodeRespones: flowResponses
      });
    } catch (error) {
      throw sanitizeOutLinkError(error);
    }
  }

  const safeFlowResponses = stripInternalQuoteFieldsFromNodeResponses(flowResponses);
  return authRes.canWrite === false
    ? stripModerationRecordsFromNodeResponses(safeFlowResponses)
    : safeFlowResponses;
}

export default NextAPI(handler);
