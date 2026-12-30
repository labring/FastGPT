import { POST } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type {
  GetUsageBodyType,
  GetUsageDashboardBodyType,
  GetUsageDashboardResponseType,
  GetUsageResponseType,
  UsageFilterOptionsBody,
  UsageFilterOptionsResponse
} from '@fastgpt/global/openapi/support/wallet/usage/api';
import {
  UsageFilterNoticeSchema,
  UsageFilterScopeReadSchema,
  type UsageFilterContext
} from '@fastgpt/global/support/wallet/usage/filter';
import {
  UsageCategoryReadSchema,
  UsageChannelReadSchema,
  UsageObjectReadSchema,
  UsageSceneReadSchema
} from '@fastgpt/global/support/wallet/usage/origin';
import { UsageSourceReadSchema } from '@fastgpt/global/support/wallet/usage/type';

const normalizeUsageFilterContext = (context: UsageFilterContext): UsageFilterContext => {
  const valid = assertResponseObject(context, 'usage filter context');
  return {
    ...valid,
    scope: UsageFilterScopeReadSchema.parse(valid.scope),
    notices: normalizeArrayResponse(valid.notices, (notice) =>
      UsageFilterNoticeSchema.parse(notice)
    ),
    selectedItems: normalizeArrayResponse(valid.selectedItems, (item) =>
      normalizeSourceMember(item, 'usage selectedItem')
    )
  };
};

/** 用量列表只保留最新请求，翻页或切换筛选时取消上一次读取，并在前端读边界归一化来源枚举与成员状态。 */
export const getUserUsages = (data: GetUsageBodyType) =>
  POST<GetUsageResponseType>({
    url: `/proApi/support/wallet/usage/getUsage`,
    data,
    config: { maxQuantity: 1 }
  }).then((res) => {
    const normalized = normalizeListResponse(res, (item) => ({
      ...item,
      source: UsageSourceReadSchema.parse(item.source),
      sourceChannel: UsageChannelReadSchema.parse(item.sourceChannel),
      relatedObjectType: UsageObjectReadSchema.parse(item.relatedObjectType),
      usageCategory: UsageCategoryReadSchema.parse(item.usageCategory),
      usageScene: UsageSceneReadSchema.parse(item.usageScene),
      list: normalizeArrayResponse(item.list, (detail) => ({
        ...detail,
        relatedObjectType: UsageObjectReadSchema.parse(detail.relatedObjectType)
      })),
      sourceMember: item.sourceMember
        ? normalizeSourceMember(item.sourceMember, 'usage sourceMember')
        : undefined
    }));
    return {
      ...normalized,
      ...(normalized.context !== undefined
        ? { context: normalizeUsageFilterContext(normalized.context) }
        : {})
    };
  });

/** 趋势查询独立保留最新请求，避免快速切换筛选时累积读取。 */
export const getDashboardData = (data: GetUsageDashboardBodyType) =>
  POST<GetUsageDashboardResponseType>({
    url: `/proApi/support/wallet/usage/getDashboardData`,
    data,
    config: {
      maxQuantity: 1
    }
  }).then((res) => {
    if (Array.isArray(res)) return res;
    const valid = assertResponseObject(res, 'usage dashboard');
    return {
      ...valid,
      context: normalizeUsageFilterContext(valid.context)
    };
  });

export const getUsageFilterOptions = (body: UsageFilterOptionsBody, controller?: AbortController) =>
  POST<UsageFilterOptionsResponse>({
    url: `/proApi/support/wallet/usage/filterOptions`,
    data: body,
    config: {
      cancelToken: controller
    }
  }).then((res) => {
    const valid = assertResponseObject(res, 'usage filter options');
    return {
      ...valid,
      context: normalizeUsageFilterContext(valid.context),
      list: normalizeArrayResponse(valid.list, (option) =>
        normalizeSourceMember(option, 'usage filter option')
      )
    };
  });
