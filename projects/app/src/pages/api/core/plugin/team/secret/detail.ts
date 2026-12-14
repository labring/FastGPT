import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  GetPluginToolSecretDetailQuerySchema,
  GetPluginToolSecretDetailResponseSchema,
  type GetPluginToolSecretDetailQueryType,
  type GetPluginToolSecretDetailResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getPluginToolSecretDetail } from '@fastgpt/service/core/plugin/secret/orchestration';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(
  req: ApiRequestProps<Record<string, never>, GetPluginToolSecretDetailQueryType>
): Promise<GetPluginToolSecretDetailResponseType> {
  const {
    query: { id, version }
  } = parseApiInput({
    req,
    querySchema: GetPluginToolSecretDetailQuerySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  const result = await getPluginToolSecretDetail({
    teamId,
    tmbId,
    id,
    version
  });

  return GetPluginToolSecretDetailResponseSchema.parse(result);
}

export default NextAPI(handler);
