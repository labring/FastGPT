import { POST } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import type {
  GetUsageBodyType,
  GetUsageDashboardBodyType,
  GetUsageDashboardResponseType,
  GetUsageResponseType,
  UsageFilterOptionsBody,
  UsageFilterOptionsResponse
} from '@fastgpt/global/openapi/support/wallet/usage/api';
import { UsageSourceReadSchema } from '@fastgpt/global/support/wallet/usage/type';

/** 用量列表只保留最新请求，翻页或切换筛选时取消上一次读取，并在前端读边界归一化来源枚举。 */
export const getUserUsages = (data: GetUsageBodyType) =>
  POST<GetUsageResponseType>({
    url: `/proApi/support/wallet/usage/getUsage`,
    data,
    config: { maxQuantity: 1 }
  }).then((res) =>
    normalizeListResponse(res, (item) => ({
      ...item,
      source: UsageSourceReadSchema.parse(item.source)
    }))
  );

/** 趋势查询独立保留最新请求，避免快速切换筛选时累积读取。 */
export const getDashboardData = (data: GetUsageDashboardBodyType) =>
  POST<GetUsageDashboardResponseType>({
    url: `/proApi/support/wallet/usage/getDashboardData`,
    data,
    config: {
      maxQuantity: 1
    }
  });

export const getUsageFilterOptions = (body: UsageFilterOptionsBody, controller?: AbortController) =>
  POST<UsageFilterOptionsResponse>({
    url: `/proApi/support/wallet/usage/filterOptions`,
    data: body,
    config: {
      cancelToken: controller
    }
  });
