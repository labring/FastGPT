import type {
  DeleteChatRecordBodyType,
  GetQuoteBodyType,
  GetQuoteResponseType,
  GetCollectionQuoteBodyType,
  GetCollectionQuoteResType,
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType,
  GetResDataQueryType,
  GetSubAgentItemsQueryType,
  GetSubAgentItemsResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { GET, POST, DELETE } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { ChatFileTypeReadSchema } from '@fastgpt/global/core/chat/schema';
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

/** 分页读取对话记录，并在读边界把跨版本未知用户附件类型降级为 unknown 通用附件。 */
export const getChatRecords = async (
  data: GetRecordsV2BodyType
): Promise<GetRecordsV2ResponseType> => {
  const response = await POST<GetRecordsV2ResponseType>({
    url: '/core/chat/record/getRecords_v2',
    data
  });
  return normalizeListResponse(response, (item) => {
    if (item.obj !== ChatRoleEnum.Human || !Array.isArray(item.value)) {
      return item;
    }
    return {
      ...item,
      value: item.value.map((val) =>
        val.file
          ? {
              ...val,
              file: {
                ...val.file,
                type: ChatFileTypeReadSchema.parse(val.file.type)
              }
            }
          : val
      )
    };
  });
};

/** 删除消息使用 JSON Body，外链鉴权数据保持对象形态。 */
export const delChatRecordById = (data: DeleteChatRecordBodyType) =>
  DELETE({ url: `/core/chat/record/delete`, data, config: { dataAsBody: true } });

export const getQuoteDataList = (data: GetQuoteBodyType) =>
  POST<GetQuoteResponseType>({ url: `/core/chat/record/getQuote`, data });

export const getCollectionQuote = (data: GetCollectionQuoteBodyType) =>
  POST<GetCollectionQuoteResType>({ url: `/core/chat/record/getCollectionQuote`, data });

/** 按根会话权限懒加载指定子 Agent 单轮执行步骤。 */
export const getSubAgentItems = (data: GetSubAgentItemsQueryType) =>
  GET<GetSubAgentItemsResponseType>({
    url: '/core/chat/subagent/items',
    params: toChatAuthQueryInput(data)
  });
