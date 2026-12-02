import { GET, POST, isAdminProUnavailableFallback } from '@/web/admin/common/request';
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

export const getUserStats = async (): Promise<GetUserStatsResponseType | undefined> => {
  const res = await GET<GetUserStatsResponseType>({ url: '/proApi/admin/dashboard/getUserStats' });
  return isAdminProUnavailableFallback(res) ? undefined : res;
};

export const getAppStats = async (): Promise<GetAppStatsResponseType | undefined> => {
  const res = await GET<GetAppStatsResponseType>({ url: '/proApi/admin/dashboard/getAppStats' });
  return isAdminProUnavailableFallback(res) ? undefined : res;
};

export const getDatasetStats = async (): Promise<GetDatasetStatsResponseType | undefined> => {
  const res = await GET<GetDatasetStatsResponseType>({
    url: '/proApi/admin/dashboard/getDatasetStats'
  });
  return isAdminProUnavailableFallback(res) ? undefined : res;
};

export const getChatFormData = async (
  params: GetDataChartsQueryType,
  config?: DashboardRequestConfig
): Promise<GetChatFormDataResponseType> => {
  const res = await GET<GetChatFormDataResponseType>({
    url: '/proApi/admin/dashboard/getChatFormData',
    params,
    config
  });
  return isAdminProUnavailableFallback(res) ? { chatAmounts: [], chatItemAmounts: [] } : res;
};

export const getWorkflowQpmRange = async (
  params: GetDataChartsQueryType
): Promise<GetQpmRangeResponseType> => {
  const res = await GET<GetQpmRangeResponseType>({
    url: '/proApi/admin/dashboard/getWorkflowQpmRange',
    params
  });
  return isAdminProUnavailableFallback(res) ? { ranges: [] } : res;
};

export const getCostFormData = async (
  data: GetDataChartsQueryType
): Promise<GetCostFormDataResponseType> => {
  const res = await POST<GetCostFormDataResponseType>({
    url: '/proApi/admin/dashboard/getCostFormData',
    data
  });
  return isAdminProUnavailableFallback(res) ? { pointUsages: [] } : res;
};

export const getPaysFormData = async (
  params: GetDataChartsQueryType
): Promise<GetPaysFormDataResponseType> => {
  const res = await GET<GetPaysFormDataResponseType>({
    url: '/proApi/admin/dashboard/getPaysFormData',
    params
  });
  return isAdminProUnavailableFallback(res)
    ? { orderAmounts: [], payAmounts: [], payTeams: [] }
    : res;
};

export const getUserFormData = async (
  params: GetDataChartsQueryType
): Promise<GetUserFormDataResponseType> => {
  const res = await GET<GetUserFormDataResponseType>({
    url: '/proApi/admin/dashboard/getUserFormData',
    params
  });
  return isAdminProUnavailableFallback(res) ? { startUserCount: 0, registeredUserCount: [] } : res;
};
