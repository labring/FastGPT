import { GET, POST, PUT } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { normalizeOptionalSourceMember } from '@/web/support/user/team/readBoundary';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import type {
  getLogKeysQuery,
  getLogKeysResponseType,
  updateLogKeysBody,
  getChartDataBody,
  getChartDataResponse,
  getTotalDataQuery,
  getTotalDataResponse,
  SearchAppChatLogsBody,
  SearchAppChatLogsResponse,
  GetLogUsersBody,
  GetLogUsersResponse,
  updateLogKeysResponseType
} from '@fastgpt/global/openapi/core/app/log/api';

const normalizeSourceCountMap = (raw: Record<string, number>): Record<string, number> => {
  const validMap = assertResponseObject(raw, 'app chart sourceCountMap');
  const normalized: Record<string, number> = {};
  for (const [key, count] of Object.entries(validMap)) {
    const source = ChatSourceReadSchema.parse(key);
    normalized[source] =
      (normalized[source] ?? 0) + (typeof count === 'number' && Number.isFinite(count) ? count : 0);
  }
  return normalized;
};

export const updateLogKeys = (data: updateLogKeysBody) =>
  PUT<updateLogKeysResponseType>({ url: '/core/app/logs/updateLogKeys', data });

export const getLogKeys = (data: getLogKeysQuery) =>
  GET<getLogKeysResponseType>({ url: '/core/app/logs/getLogKeys', params: data });

/** 搜索应用对话日志，并在读边界归一化跨版本未知来源类型（归入 unknown 分组）。 */
export const searchAppChatLogs = async (
  data: SearchAppChatLogsBody,
  cancelToken?: AbortController
): Promise<SearchAppChatLogsResponse> => {
  const response = await POST<SearchAppChatLogsResponse>({
    url: '/core/app/logs/search',
    data,
    config: { cancelToken }
  });
  return normalizeListResponse(response, (item) => ({
    ...item,
    source: ChatSourceReadSchema.parse(item.source),
    ...(item.sourceMember !== undefined
      ? {
          sourceMember: normalizeOptionalSourceMember(item.sourceMember, 'app log sourceMember')
        }
      : {}),
    ...(item.authMember !== undefined
      ? {
          authMember: normalizeOptionalSourceMember(item.authMember, 'app log authMember')
        }
      : {}),
    ...(item.publishSource !== undefined
      ? {
          publishSource: isPlainRecord(item.publishSource)
            ? {
                ...item.publishSource,
                ...(item.publishSource.type !== undefined
                  ? { type: ChatSourceReadSchema.parse(item.publishSource.type) }
                  : {})
              }
            : undefined
        }
      : {})
  }));
};

export const getAppTotalData = (data: getTotalDataQuery) =>
  GET<getTotalDataResponse>({ url: '/proApi/core/app/logs/getTotalData', params: data });

/** 获取应用统计图表数据，并将跨版本未知渠道计数折入 unknown 桶，避免堆叠图静默丢数。 */
export const getAppChartData = async (data: getChartDataBody): Promise<getChartDataResponse> => {
  const response = assertResponseObject(
    await POST<getChartDataResponse>({
      url: '/proApi/core/app/logs/getChartData',
      data
    }),
    'app chart data'
  );
  return {
    ...response,
    userData: normalizeArrayResponse(response.userData, (point) => {
      const validPoint = assertResponseObject(point, 'app chart userData point');
      const validSummary = assertResponseObject(validPoint.summary, 'app chart userData summary');
      return {
        ...validPoint,
        summary: {
          ...validSummary,
          sourceCountMap: normalizeSourceCountMap(validSummary.sourceCountMap)
        }
      };
    })
  };
};

export const getLogUsers = (data: GetLogUsersBody) =>
  POST<GetLogUsersResponse>({ url: '/core/app/logs/getUsers', data, config: { maxQuantity: 1 } });
