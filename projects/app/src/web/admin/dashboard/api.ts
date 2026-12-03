import { GET, POST } from '@/web/admin/common/request';
import type {
  GetAppStatsResponseType,
  GetChatFormDataResponseType,
  GetCostFormDataResponseType,
  GetDataChartsQueryType,
  GetDatasetStatsResponseType,
  GetPaysFormDataResponseType,
  GetQpmRangeResponseType,
  GetUserFormDataResponseType,
  GetUserStatsResponseType
} from '@fastgpt/global/openapi/admin/dashboard/api';

type DashboardRequestConfig = Parameters<typeof GET>[0]['config'];

export const getUserStats = () =>
  GET<GetUserStatsResponseType>({ url: '/proApi/admin/dashboard/getUserStats' });

export const getAppStats = () =>
  GET<GetAppStatsResponseType>({ url: '/proApi/admin/dashboard/getAppStats' });

export const getDatasetStats = () =>
  GET<GetDatasetStatsResponseType>({ url: '/proApi/admin/dashboard/getDatasetStats' });

export const getChatFormData = (params: GetDataChartsQueryType, config?: DashboardRequestConfig) =>
  GET<GetChatFormDataResponseType>({
    url: '/proApi/admin/dashboard/getChatFormData',
    params,
    config
  });

export const getWorkflowQpmRange = (params: GetDataChartsQueryType) =>
  GET<GetQpmRangeResponseType>({ url: '/proApi/admin/dashboard/getWorkflowQpmRange', params });

export const getCostFormData = (data: GetDataChartsQueryType) =>
  POST<GetCostFormDataResponseType>({ url: '/proApi/admin/dashboard/getCostFormData', data });

export const getPaysFormData = (params: GetDataChartsQueryType) =>
  GET<GetPaysFormDataResponseType>({ url: '/proApi/admin/dashboard/getPaysFormData', params });

export const getUserFormData = (params: GetDataChartsQueryType) =>
  GET<GetUserFormDataResponseType>({ url: '/proApi/admin/dashboard/getUserFormData', params });
