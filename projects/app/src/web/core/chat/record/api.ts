import type {
  DeleteChatRecordBodyType,
  GetQuoteBodyType,
  GetQuoteResponseType,
  GetCollectionQuoteBodyType,
  GetCollectionQuoteResType,
  GetCollectionMediaTimelineBodyType,
  GetCollectionMediaTimelineResType,
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType,
  GetResDataQueryType,
  GetSubAgentItemsQueryType,
  GetSubAgentItemsResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { GET, POST, DELETE } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  normalizeChatHistoryItemRes,
  normalizeChatRecordFileTypes,
  toChatAuthQueryInput
} from '@/web/core/chat/utils';

/**
 * get detail responseData by dataId, chat target and chatId
 */
export const getChatResData = async (
  data: GetResDataQueryType
): Promise<ChatHistoryItemResType[]> => {
  const response = await GET<ChatHistoryItemResType[]>({
    url: `/core/chat/record/getResData`,
    params: toChatAuthQueryInput(data)
  });
  return normalizeArrayResponse(response, (item) =>
    normalizeChatHistoryItemRes(assertResponseObject(item, 'chat response'))
  );
};

/** 分页读取对话记录，并在读边界把跨版本未知用户附件类型降级为 unknown 通用附件。 */
export const getChatRecords = async (
  data: GetRecordsV2BodyType
): Promise<GetRecordsV2ResponseType> => {
  const response = await POST<GetRecordsV2ResponseType>({
    url: '/core/chat/record/getRecords_v2',
    data
  });
  return normalizeListResponse(response, normalizeChatRecordFileTypes);
};

/** 删除消息使用 JSON Body，外链鉴权数据保持对象形态。 */
export const delChatRecordById = (data: DeleteChatRecordBodyType) =>
  DELETE({ url: `/core/chat/record/delete`, data, config: { dataAsBody: true } });

export const getQuoteDataList = (data: GetQuoteBodyType) =>
  POST<GetQuoteResponseType>({ url: `/core/chat/record/getQuote`, data });

export const getCollectionQuote = (data: GetCollectionQuoteBodyType) =>
  POST<GetCollectionQuoteResType>({ url: `/core/chat/record/getCollectionQuote`, data });

export const getCollectionMediaTimeline = (data: GetCollectionMediaTimelineBodyType) =>
  POST<GetCollectionMediaTimelineResType>({
    url: `/core/chat/record/getCollectionMediaTimeline`,
    data
  });

/** 按根会话权限懒加载指定子 Agent 单轮执行步骤。 */
export const getSubAgentItems = (data: GetSubAgentItemsQueryType) =>
  GET<GetSubAgentItemsResponseType>({
    url: '/core/chat/subagent/items',
    params: toChatAuthQueryInput(data)
  });
