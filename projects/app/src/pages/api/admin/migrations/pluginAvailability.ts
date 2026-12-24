import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  SystemMigrationPluginAvailabilityResponseSchema,
  type SystemMigrationPluginAvailabilityResponse
} from '@fastgpt/global/migration/schema';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import { getSystemMigrationPluginAvailability } from '@/migration/pluginAvailability';
import { NextAPI } from '@/service/middleware/entry';

/** 返回版本升级页所需的插件分类可用性与 Marketplace 连通状态汇总。 */
async function handler(req: ApiRequestProps): Promise<SystemMigrationPluginAvailabilityResponse> {
  await authSystemAdmin({ req });
  return SystemMigrationPluginAvailabilityResponseSchema.parse(
    await getSystemMigrationPluginAvailability()
  );
}

export default NextAPI(handler);
