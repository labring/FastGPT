import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  DeletePluginToolTagQuerySchema,
  type DeletePluginToolTagQuery
} from '@fastgpt/global/openapi/core/plugin/admin/tool/tag/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

export async function handler(
  req: ApiRequestProps<Record<string, never>, DeletePluginToolTagQuery>
): Promise<void> {
  await authSystemAdmin({ req });

  const { tagId } = parseApiInput({ req, querySchema: DeletePluginToolTagQuerySchema }).query;

  const deleted = await runInTransaction(
    async (tx) => {
      const deletedCount = await injectRepo(SystemPluginToolTagRepoToken).deleteByTagId({
        tagId,
        tx
      });
      if (deletedCount === 0) {
        return false;
      }

      await injectRepo(SystemPluginToolRepoToken).removeTagFromAll({ tagId, tx });
      return true;
    },
    { repos: [SystemPluginToolTagRepoToken, SystemPluginToolRepoToken] }
  );

  if (!deleted) {
    return Promise.reject('Tag not found');
  }
}

export default NextAPI(handler);
