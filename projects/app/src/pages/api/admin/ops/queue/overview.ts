import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  GetAdminOpsQueueOverviewResponseSchema,
  type GetAdminOpsQueueOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/queue';
import { getAdminOpsQueueOverviewData } from '@fastgpt/service/common/opsQueue/service';
import { serviceEnv } from '@fastgpt/service/env';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/**
 * Admin Ops API - 获取后台任务（BullMQ 队列）实时总览与近 24h 异常事件计数。
 * 仅超级管理员 root 可访问，自动按服务端 PRO_URL 判定开源版/商业版队列可见范围。
 */
async function handler(req: ApiRequestProps): Promise<GetAdminOpsQueueOverviewResponse> {
  if (req.method !== 'GET') {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  await authSystemAdmin({ req });

  const isProService = Boolean(serviceEnv.PRO_URL);
  const overview = await getAdminOpsQueueOverviewData({ isProService });

  return GetAdminOpsQueueOverviewResponseSchema.parse(overview);
}

export default NextAPI(handler);
