import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  UpdatePluginToolTagBodySchema,
  type UpdatePluginToolTagBody
} from '@fastgpt/global/openapi/core/plugin/admin/tool/tag/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps<UpdatePluginToolTagBody>): Promise<void> {
  await authSystemAdmin({ req });

  const { tagId, tagName } = parseApiInput({
    req,
    bodySchema: UpdatePluginToolTagBodySchema
  }).body;

  const { matchedCount } = await injectRepo(SystemPluginToolTagRepoToken).updateNameByTagId({
    tagId,
    data: { tagName: tagName.trim() }
  });

  if (matchedCount === 0) {
    return Promise.reject('Tag not found');
  }
}

export default NextAPI(handler);
