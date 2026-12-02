import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  ListPluginToolSecretsQuerySchema,
  ListPluginToolSecretsResponseSchema,
  type ListPluginToolSecretsQueryType,
  type ListPluginToolSecretsResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { listPluginToolSecrets } from '@fastgpt/service/core/plugin/secret/controller';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(
  req: ApiRequestProps<Record<string, never>, ListPluginToolSecretsQueryType>
): Promise<ListPluginToolSecretsResponseType> {
  const {
    query: { toolId, source, version, selectedSecretId }
  } = parseApiInput({
    req,
    querySchema: ListPluginToolSecretsQuerySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  const result = await listPluginToolSecrets({
    teamId,
    tmbId,
    toolId,
    source,
    version,
    selectedSecretId
  });

  return ListPluginToolSecretsResponseSchema.parse(result);
}

export default NextAPI(handler);
