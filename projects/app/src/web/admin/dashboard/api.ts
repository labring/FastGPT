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
  GET<GetUserStatsResponseType, undefined>({
    url: '/proApi/admin/dashboard/getUserStats',
    config: { fallback: undefined }
  });

export const getAppStats = () =>
  GET<GetAppStatsResponseType, undefined>({
    url: '/proApi/admin/dashboard/getAppStats',
    config: { fallback: undefined }
  });

export const getDatasetStats = () =>
  GET<GetDatasetStatsResponseType, undefined>({
    url: '/proApi/admin/dashboard/getDatasetStats',
    config: { fallback: undefined }
  });

export const getChatFormData = (params: GetDataChartsQueryType, config?: DashboardRequestConfig) =>
  GET<GetChatFormDataResponseType>({
    url: '/proApi/admin/dashboard/getChatFormData',
    params,
    config: {
      ...config,
      fallback: { chatAmounts: [], chatItemAmounts: [] }
    }
  });

export const getWorkflowQpmRange = (params: GetDataChartsQueryType) =>
  GET<GetQpmRangeResponseType>({
    url: '/proApi/admin/dashboard/getWorkflowQpmRange',
    params,
    config: { fallback: { ranges: [] } }
  });

export const getCostFormData = (data: GetDataChartsQueryType) =>
  POST<GetCostFormDataResponseType>({
    url: '/proApi/admin/dashboard/getCostFormData',
    data,
    config: { fallback: { pointUsages: [] } }
  });

export const getPaysFormData = (params: GetDataChartsQueryType) =>
  GET<GetPaysFormDataResponseType>({
    url: '/proApi/admin/dashboard/getPaysFormData',
    params,
    config: { fallback: { orderAmounts: [], payAmounts: [], payTeams: [] } }
  });

export const getUserFormData = (params: GetDataChartsQueryType) =>
  GET<GetUserFormDataResponseType>({
    url: '/proApi/admin/dashboard/getUserFormData',
    params,
    config: { fallback: { startUserCount: 0, registeredUserCount: [] } }
  });
