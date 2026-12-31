import { appEnv } from '@/env';
import { NextAPI } from '@/service/middleware/entry';
import {
  GetModelPresetStatusResponseSchema,
  type GetModelPresetStatusResponse
} from '@fastgpt/global/openapi/core/ai/model/preset';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  getModelPresetStatus,
  isMarketplaceEnabledForPresets
} from '@fastgpt/service/core/ai/model/preset/service';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/* ============================================================================
 * API: 获取模型预设状态
 * Route: GET /api/core/ai/model/preset/status
 * Method: GET
 * Description: 返回当前已加载模型预设的更新时间、模型与提供商数量，以及插件市场启用与可达状态
 * Tags: ['Model', 'Admin', 'Read']
 * ============================================================================ */

async function handler(req: ApiRequestProps): Promise<GetModelPresetStatusResponse> {
  if (req.method !== 'GET') {
    throw new ApiHttpError(405, 'Method not allowed');
  }

  await authSystemAdmin({ req });

  const status = await getModelPresetStatus({
    marketplaceEnabled: isMarketplaceEnabledForPresets({
      disableMarketplace: appEnv.DISABLE_MARKETPLACE
    })
  });

  return GetModelPresetStatusResponseSchema.parse(status);
}

export default NextAPI(handler);
