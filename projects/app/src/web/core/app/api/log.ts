import { GET, POST, PUT } from '@/web/common/api/request';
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
  GetAppChatLogRowBody,
  GetAppChatLogRowResponse,
  GetLogUsersBody,
  GetLogUsersResponse,
  updateLogKeysResponseType
} from '@fastgpt/global/openapi/core/app/log/api';

export const updateLogKeys = (data: updateLogKeysBody) =>
  PUT<updateLogKeysResponseType>({ url: '/core/app/logs/updateLogKeys', data });

export const getLogKeys = (data: getLogKeysQuery) =>
  GET<getLogKeysResponseType>({ url: '/core/app/logs/getLogKeys', params: data });

export const searchAppChatLogs = (data: SearchAppChatLogsBody, cancelToken?: AbortController) =>
  POST<SearchAppChatLogsResponse>({ url: '/core/app/logs/search', data, config: { cancelToken } });

export const getAppChatLogRow = (data: GetAppChatLogRowBody, cancelToken: AbortController) =>
  POST<GetAppChatLogRowResponse>({ url: '/core/app/logs/getRow', data, config: { cancelToken } });

export const getAppTotalData = (data: getTotalDataQuery) =>
  GET<getTotalDataResponse>({ url: '/proApi/core/app/logs/getTotalData', params: data });

export const getAppChartData = (data: getChartDataBody) =>
  POST<getChartDataResponse>({ url: '/proApi/core/app/logs/getChartData', data });

export const getLogUsers = (data: GetLogUsersBody) =>
  POST<GetLogUsersResponse>({ url: '/core/app/logs/getUsers', data, config: { maxQuantity: 1 } });
