import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import type {
  GetAllSystemAppsBodyType,
  GetAllSystemAppTypeToolsResponse
} from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import { GetAllSystemAppsBodySchema } from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export type ListAppBody = GetAllSystemAppsBodyType;

/**
 * 获取所有用户的插件，用于插件配置时选择
 */
async function handler(
  req: ApiRequestProps<ListAppBody>
): Promise<GetAllSystemAppTypeToolsResponse> {
  const { searchKey } = parseApiInput({ req, bodySchema: GetAllSystemAppsBodySchema }).body;
  await authSystemAdmin({ req });

  const plugins = await injectRepo(AppRepoToken).listSystemWorkflowTools({
    searchKey,
    limit: searchKey ? 20 : 100
  });

  return plugins.map((plugin) => ({
    _id: plugin._id,
    avatar: plugin.avatar,
    name: plugin.name
  }));
}

export default NextAPI(handler);
