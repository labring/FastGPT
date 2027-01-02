import { appEnv } from '@/env';
import { NextAPI } from '@/service/middleware/entry';
import {
  SyncModelPresetsResponseSchema,
  type SyncModelPresetsResponse
} from '@fastgpt/global/openapi/core/ai/model/preset';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  isMarketplaceEnabledForPresets,
  syncModelPresetsFromMarketplace
} from '@fastgpt/service/core/ai/model/preset/service';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';

/* ============================================================================
 * API: 从插件市场增量同步模型预设
 * Route: POST /api/core/ai/model/preset/sync
 * Method: POST
 * Description: 按提供商 ETag 增量拉取插件市场最新模型预设并热更新
 * Tags: ['Model', 'Admin', 'Write']
 * ============================================================================ */

async function handler(req: ApiRequestProps): Promise<SyncModelPresetsResponse> {
  if (req.method !== 'POST') {
    throw new ApiHttpError(405, 'Method not allowed');
  }

  const auth = await authSystemAdmin({ req });

  const result = await syncModelPresetsFromMarketplace({
    trigger: 'manual',
    marketplaceEnabled: isMarketplaceEnabledForPresets({
      disableMarketplace: appEnv.DISABLE_MARKETPLACE
    }),
    audit: {
      userId: auth.userId,
      teamId: auth.teamId,
      tmbId: auth.tmbId
    }
  });

  return SyncModelPresetsResponseSchema.parse(result);
}

export default NextAPI(handler);
