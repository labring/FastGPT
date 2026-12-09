import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  CreatePluginToolTagBodySchema,
  type CreatePluginToolTagBody
} from '@fastgpt/global/openapi/core/plugin/admin/tool/tag/api';
import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export type CreatePluginTagQuery = Record<string, never>;

export type CreatePluginTagResponse = SystemPluginToolTagType;

async function handler(
  req: ApiRequestProps<CreatePluginToolTagBody, CreatePluginTagQuery>,
  _res: ApiResponseType<any>
): Promise<CreatePluginTagResponse> {
  await authSystemAdmin({ req });

  const { tagName } = parseApiInput({ req, bodySchema: CreatePluginToolTagBodySchema }).body;

  if (!tagName || !tagName.trim()) {
    return Promise.reject('Tag name is required');
  }

  const tagRepo = injectRepo(SystemPluginToolTagRepoToken);
  const minTagOrder = await tagRepo.findMinTagOrder();

  return tagRepo.create({
    data: {
      tagId: getNanoid(6),
      tagName: tagName.trim(),
      tagOrder: minTagOrder !== null ? minTagOrder - 1 : 0
    }
  });
}

export default NextAPI(handler);
