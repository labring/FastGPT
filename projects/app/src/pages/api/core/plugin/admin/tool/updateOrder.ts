import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  UpdateToolOrderBodySchema,
  type UpdateToolOrderBodyType
} from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export type updateToolOrderQuery = Record<string, never>;

export type updateToolOrderBody = UpdateToolOrderBodyType;

export type updateToolOrderResponse = Record<string, never>;

async function handler(
  req: ApiRequestProps<updateToolOrderBody, updateToolOrderQuery>,
  _res: ApiResponseType<any>
): Promise<updateToolOrderResponse> {
  await authSystemAdmin({ req });
  const { plugins } = parseApiInput({ req, bodySchema: UpdateToolOrderBodySchema }).body;

  await injectRepo(SystemPluginToolRepoToken).upsertPluginOrders({
    data: {
      plugins: plugins.map((plugin, index) => ({
        pluginId: plugin.pluginId,
        pluginOrder: index
      }))
    }
  });
  return {};
}

export default NextAPI(handler);
