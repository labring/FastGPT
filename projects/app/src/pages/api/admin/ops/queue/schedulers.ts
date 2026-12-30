import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { enrichAdminOpsQueueSchedulers } from '@/service/admin/queueOps';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAdminOpsQueueSchedulersQuerySchema,
  GetAdminOpsQueueSchedulersResponseSchema,
  type GetAdminOpsQueueSchedulersQueryInput,
  type GetAdminOpsQueueSchedulersResponse
} from '@fastgpt/global/openapi/admin/ops/queue';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { listAdminOpsQueueSchedulersData } from '@fastgpt/service/common/opsQueue/service';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { serviceEnv } from '@fastgpt/service/env';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 分页只读查询指定受管队列的定时调度规则（Job Schedulers）并安全回表资源名称。
 * 仅超级管理员 root 可访问。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAdminOpsQueueSchedulersQueryInput>
): Promise<GetAdminOpsQueueSchedulersResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAdminOpsQueueSchedulersQuerySchema
  });
  const { offset, pageSize } = normalizePagination(query);
  const isProService = Boolean(serviceEnv.PRO_URL);

  const page = await listAdminOpsQueueSchedulersData({
    isProService,
    queueName: query.queueName,
    offset,
    pageSize
  });
  const list = await enrichAdminOpsQueueSchedulers(page.list);

  return GetAdminOpsQueueSchedulersResponseSchema.parse({
    total: page.total,
    list
  });
}

export default NextAPI(handler);
