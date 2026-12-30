import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { enrichAdminOpsQueueJobs } from '@/service/admin/queueOps';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAdminOpsQueueJobsQuerySchema,
  GetAdminOpsQueueJobsResponseSchema,
  type GetAdminOpsQueueJobsQueryInput,
  type GetAdminOpsQueueJobsResponse
} from '@fastgpt/global/openapi/admin/ops/queue';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { listAdminOpsQueueJobsData } from '@fastgpt/service/common/opsQueue/service';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { serviceEnv } from '@fastgpt/service/env';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 分页只读查询指定受管队列的脱敏任务列表并安全回表资源名称。
 * 仅超级管理员 root 可访问，严禁返回裸 job.data。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, GetAdminOpsQueueJobsQueryInput>
): Promise<GetAdminOpsQueueJobsResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const { query } = parseApiInput({
    req,
    querySchema: GetAdminOpsQueueJobsQuerySchema
  });
  const { offset, pageSize } = normalizePagination(query);
  const isProService = Boolean(serviceEnv.PRO_URL);

  const page = await listAdminOpsQueueJobsData({
    isProService,
    queueName: query.queueName,
    state: query.state,
    offset,
    pageSize
  });
  const list = await enrichAdminOpsQueueJobs(page.list);

  return GetAdminOpsQueueJobsResponseSchema.parse({
    total: page.total,
    list
  });
}

export default NextAPI(handler);
