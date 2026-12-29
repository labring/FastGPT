import { NextAPI } from '@/service/middleware/entry';
import {
  GetExternalDatasetPluginListResponseSchema,
  type GetExternalDatasetPluginListResponse
} from '@fastgpt/global/openapi/core/dataset/external/api';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { listAvailableExternalDatasetPlugins } from '@fastgpt/service/core/dataset/externalDataset/plugins';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

export async function handler(req: ApiRequestProps): Promise<GetExternalDatasetPluginListResponse> {
  await authUserPer({
    req,
    authToken: true,
    authApiKey: true,
    per: ReadPermissionVal
  });

  const lang = req.headers ? getLocale(req) : undefined;
  const plugins = await listAvailableExternalDatasetPlugins({ lang });
  return GetExternalDatasetPluginListResponseSchema.parse(plugins);
}

export default NextAPI(handler);
