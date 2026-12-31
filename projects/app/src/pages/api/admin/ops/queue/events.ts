import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { enrichAdminOpsQueueEvents } from '@/service/admin/queueOps';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAdminOpsQueueEventsQuerySchema,
  GetAdminOpsQueueEventsResponseSchema,
  type GetAdminOpsQueueEventsQueryInput,
  type GetAdminOpsQueueEventsResponse
} from '@fastgpt/global/openapi/admin/ops/queue';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { listAdminOpsQueueEventsData } from '@fastgpt/service/common/opsQueue/service';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { serviceEnv } from '@fastgpt/service/env';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 分页只读查询后台任务历史异常事件流（ops_events, domain: 'queue'）并返回分类计数汇总。
 * 仅超级管理员 root 可访问。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAdminOpsQueueEventsQueryInput>
): Promise<GetAdminOpsQueueEventsResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAdminOpsQueueEventsQuerySchema
  });
  const { offset, pageSize } = normalizePagination(query);
  const isProService = Boolean(serviceEnv.PRO_URL);

  const page = await listAdminOpsQueueEventsData({
    isProService,
    range: query.range,
    queueName: query.queueName,
    level: query.level,
    operation: query.operation,
    category: query.category,
    keyword: query.keyword,
    offset,
    pageSize
  });
  const list = await enrichAdminOpsQueueEvents(page.list);

  return GetAdminOpsQueueEventsResponseSchema.parse({
    total: page.total,
    list,
    summaryByCategory: page.summaryByCategory
  });
}

export default NextAPI(handler);
