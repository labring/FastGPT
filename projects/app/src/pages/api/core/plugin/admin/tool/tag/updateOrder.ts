import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  UpdatePluginToolTagOrderBodySchema,
  type UpdatePluginToolTagOrderBody
} from '@fastgpt/global/openapi/core/plugin/admin/tool/tag/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(req: ApiRequestProps<UpdatePluginToolTagOrderBody>): Promise<void> {
  await authSystemAdmin({ req });

  const { tags } = parseApiInput({
    req,
    bodySchema: UpdatePluginToolTagOrderBodySchema
  }).body;

  await runInTransaction(
    async (tx) => {
      await injectRepo(SystemPluginToolTagRepoToken).updateOrders({
        data: { tags },
        tx
      });
    },
    { repos: [SystemPluginToolTagRepoToken] }
  );
}

export default NextAPI(handler);
