import { GET, POST, PUT } from '@/web/common/api/request';
import type {
  ChatInputGuideListBodyType,
  ChatInputGuideListResponseType,
  CountChatInputGuideTotalQueryType,
  CountChatInputGuideTotalResponseType,
  CreateChatInputGuideBodyType,
  CreateChatInputGuideResponseType,
  UpdateChatInputGuideBodyType,
  DeleteChatInputGuideBodyType,
  QueryChatInputGuideBodyType,
  QueryChatInputGuideResponseType,
  DeleteAllChatInputGuideBodyType
} from '@fastgpt/global/openapi/core/chat/inputGuide/api';
import { toChatAuthQueryInput } from '@/web/core/chat/utils';

export const getCountChatInputGuideTotal = (data: CountChatInputGuideTotalQueryType) =>
  GET<CountChatInputGuideTotalResponseType>({
    url: `/core/chat/inputGuide/countTotal`,
    params: data
  });
/**
 * Get chat input guide list
 */
export const getChatInputGuideList = (data: ChatInputGuideListBodyType) =>
  POST<ChatInputGuideListResponseType>({ url: `/core/chat/inputGuide/list`, data });

export const queryChatInputGuideList = (data: QueryChatInputGuideBodyType, url?: string) => {
  if (url) {
    return GET<QueryChatInputGuideResponseType>({
      url,
      params: toChatAuthQueryInput(data),
      config: {
        withCredentials: !url
      }
    });
  }
  return POST<QueryChatInputGuideResponseType>({
    url: `/core/chat/inputGuide/query`,
    data,
    config: {
      maxQuantity: 1
    }
  });
};

export const postChatInputGuides = (data: CreateChatInputGuideBodyType) =>
  POST<CreateChatInputGuideResponseType>({ url: `/core/chat/inputGuide/create`, data });
export const putChatInputGuide = (data: UpdateChatInputGuideBodyType) =>
  PUT({ url: `/core/chat/inputGuide/update`, data });
export const delChatInputGuide = (data: DeleteChatInputGuideBodyType) =>
  POST({ url: `/core/chat/inputGuide/delete`, data });
export const delAllChatInputGuide = (data: DeleteAllChatInputGuideBodyType) =>
  POST({ url: `/core/chat/inputGuide/deleteAll`, data });
