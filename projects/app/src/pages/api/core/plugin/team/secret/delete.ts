import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  DeletePluginToolSecretQuerySchema,
  type DeletePluginToolSecretQueryType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { deletePluginToolSecret } from '@fastgpt/service/core/plugin/secret/orchestration';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(
  req: ApiRequestProps<Record<string, never>, DeletePluginToolSecretQueryType>
): Promise<void> {
  const {
    query: { id }
  } = parseApiInput({
    req,
    querySchema: DeletePluginToolSecretQuerySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  await deletePluginToolSecret({
    teamId,
    tmbId,
    id
  });
}

export default NextAPI(handler);
