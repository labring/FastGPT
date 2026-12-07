import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { type GetPluginTagListResponse } from '@fastgpt/global/openapi/core/plugin/toolTag/api';

export type GetPluginTagListQuery = Record<string, never>;

export type GetPluginTagListBody = Record<string, never>;

async function handler(
  req: ApiRequestProps<GetPluginTagListBody, GetPluginTagListQuery>,
  _res: ApiResponseType<any>
): Promise<GetPluginTagListResponse> {
  await authCert({ req, authToken: true });

  return injectRepo(SystemPluginToolTagRepoToken).listAll();
}

export default NextAPI(handler);
