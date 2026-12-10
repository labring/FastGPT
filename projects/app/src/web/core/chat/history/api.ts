import { CHAT_GENERATION_STATUS_BATCH_SIZE } from '@fastgpt/global/core/chat/constants';
import { ChatGenerateStatusReadSchema } from '@fastgpt/global/core/chat/schema';
import { POST, PUT, DELETE } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { toChatAuthQueryInput } from '@/web/core/chat/utils';
import type {
  ChatBatchDeleteBodyType,
  DelChatHistoryType,
  ClearChatHistoriesType,
  GetHistoriesBodyType,
  GetHistoriesResponseType,
  GetHistoryStatusBodyType,
  GetHistoryStatusResponseType,
  MarkChatReadBodyType,
  UpdateHistoryBodyType
} from '@fastgpt/global/openapi/core/chat/history/api';

const OptionalChatGenerateStatusReadSchema = ChatGenerateStatusReadSchema.optional();

/** 获取会话历史分页，并在读边界归一化跨版本数字生成态（未知数值降级为 done 避免轮询死锁）。 */
export const getChatHistories = async (
  data: GetHistoriesBodyType
): Promise<GetHistoriesResponseType> => {
  const response = await POST<GetHistoriesResponseType>({
    url: '/core/chat/history/getHistories',
    data
  });
  return normalizeListResponse(response, (item) => ({
    ...item,
    ...(item.chatGenerateStatus !== undefined
      ? { chatGenerateStatus: OptionalChatGenerateStatusReadSchema.parse(item.chatGenerateStatus) }
      : {})
  }));
};

/**
 * 批量刷新会话 lease 状态。滚动加载的列表可能超过接口上限，去重后分批请求并合并结果。
 * 任一批失败向上传递，由调用方保留整轮原状态并重试；空列表不发送请求。
 */
export const getChatHistoryStatus = async (
  data: GetHistoryStatusBodyType
): Promise<GetHistoryStatusResponseType> => {
  const chatIds = [...new Set(data.chatIds)];
  const list: GetHistoryStatusResponseType['list'] = [];
  for (let offset = 0; offset < chatIds.length; offset += CHAT_GENERATION_STATUS_BATCH_SIZE) {
    const result = await POST<GetHistoryStatusResponseType>({
      url: '/core/chat/history/getHistoryStatus',
      data: {
        ...data,
        chatIds: chatIds.slice(offset, offset + CHAT_GENERATION_STATUS_BATCH_SIZE)
      }
    });
    list.push(
      ...normalizeListResponse(result, (item) => ({
        ...item,
        ...(item.chatGenerateStatus !== undefined
          ? {
              chatGenerateStatus: OptionalChatGenerateStatusReadSchema.parse(
                item.chatGenerateStatus
              )
            }
          : {})
      })).list
    );
  }
  return { list };
};

export const postMarkChatRead = (data: MarkChatReadBodyType) =>
  POST<void>({ url: '/core/chat/history/markRead', data });

// 修改历史记录: 标题/置顶
export const putChatHistory = (data: UpdateHistoryBodyType) =>
  PUT({ url: '/core/chat/history/updateHistory', data });

// delete one history (soft delete)
export const delChatHistoryById = (data: DelChatHistoryType) =>
  DELETE({ url: `/core/chat/history/delHistory`, data: toChatAuthQueryInput(data) });

// clear all histories by chat target
export const delClearChatHistories = (data: ClearChatHistoriesType) =>
  DELETE({ url: `/core/chat/history/clearHistories`, data: toChatAuthQueryInput(data) });

// Log manger
export const batchDeleteChatHistories = (data: ChatBatchDeleteBodyType) =>
  POST<void>({ url: `/core/chat/history/batchDelete`, data });
