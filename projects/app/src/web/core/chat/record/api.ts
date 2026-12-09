import type {
  DeleteChatRecordBodyType,
  GetQuoteBodyType,
  GetQuoteResponseType,
  GetCollectionQuoteBodyType,
  GetCollectionQuoteResType,
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType,
  GetResDataQueryType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { GET, POST, DELETE } from '@/web/common/api/request';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { toChatAuthQueryInput } from '@/web/core/chat/utils';

/**
 * get detail responseData by dataId, chat target and chatId
 */
export const getChatResData = (data: GetResDataQueryType) =>
  GET<ChatHistoryItemResType[]>({
    url: `/core/chat/record/getResData`,
    params: toChatAuthQueryInput(data)
  });

export const getChatRecords = (data: GetRecordsV2BodyType) =>
  POST<GetRecordsV2ResponseType>({ url: '/core/chat/record/getRecords_v2', data });

/** 删除消息使用 JSON Body，外链鉴权数据保持对象形态。 */
export const delChatRecordById = (data: DeleteChatRecordBodyType) =>
  DELETE({ url: `/core/chat/record/delete`, data, config: { dataAsBody: true } });

export const getQuoteDataList = (data: GetQuoteBodyType) =>
  POST<GetQuoteResponseType>({ url: `/core/chat/record/getQuote`, data });

export const getCollectionQuote = (data: GetCollectionQuoteBodyType) =>
  POST<GetCollectionQuoteResType>({ url: `/core/chat/record/getCollectionQuote`, data });
