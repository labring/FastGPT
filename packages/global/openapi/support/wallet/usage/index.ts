import { createExportPaths, exportPaths, usageFilterUnsupportedResponse } from '../../../download';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  ExportUsageBodySchema,
  GetUsageBodySchema,
  GetUsageDashboardBodySchema,
  GetUsageDashboardResponseSchema,
  GetUsageResponseSchema,
  UsageFilterOptionsBodySchema,
  UsageFilterOptionsResponseSchema
} from './api';

export const WalletUsagePath: OpenAPIPath = {
  '/proApi/support/wallet/usage/filterOptions': {
    post: {
      summary: '浏览使用记录筛选选项或校验导出范围',
      tags: [DevApiTagsMap.walletUsage],
      requestBody: { content: { 'application/json': { schema: UsageFilterOptionsBodySchema } } },
      responses: {
        200: {
          description: '只读选项及筛选上下文',
          content: { 'application/json': { schema: UsageFilterOptionsResponseSchema } }
        }
      }
    }
  },
  ...createExportPaths({
    path: exportPaths.exportUsage,
    summary: '导出使用记录',
    description: '按筛选条件导出时间、成员、类型、关联对象、Token 消耗和积分消耗六列 XLSX',
    tags: [DevApiTagsMap.walletUsage],
    body: ExportUsageBodySchema
  }),
  '/proApi/support/wallet/usage/getDashboardData': {
    post: {
      summary: '获取使用趋势数据',
      description: '按时间、成员、类别、场景和入口汇总团队积分，返回列表与筛选上下文',
      tags: [DevApiTagsMap.walletUsage],
      requestBody: {
        content: { 'application/json': { schema: GetUsageDashboardBodySchema } }
      },
      responses: {
        200: {
          description: '成功返回使用趋势数据',
          content: { 'application/json': { schema: GetUsageDashboardResponseSchema } }
        },
        501: usageFilterUnsupportedResponse
      }
    }
  },
  '/proApi/support/wallet/usage/getUsage': {
    post: {
      summary: '获取使用记录',
      description: '默认分页查询团队主单，指定 usageId 时复核成员权限并返回同一快照的主单与明细',
      tags: [DevApiTagsMap.walletUsage],
      requestBody: {
        content: { 'application/json': { schema: GetUsageBodySchema } }
      },
      responses: {
        200: {
          description: '成功返回使用记录',
          content: { 'application/json': { schema: GetUsageResponseSchema } }
        },
        501: usageFilterUnsupportedResponse
      }
    }
  }
};
