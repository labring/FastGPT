import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  CreatePluginToolSecretBodySchema,
  CreatePluginToolSecretResponseSchema,
  type CreatePluginToolSecretBodyType,
  type CreatePluginToolSecretResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createPluginToolSecret } from '@fastgpt/service/core/plugin/secret/controller';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(
  req: ApiRequestProps<CreatePluginToolSecretBodyType>
): Promise<CreatePluginToolSecretResponseType> {
  const {
    body: { toolId, source, version, name, description, collaborators, secretsVal }
  } = parseApiInput({
    req,
    bodySchema: CreatePluginToolSecretBodySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  const result = await createPluginToolSecret({
    teamId,
    tmbId,
    toolId,
    source,
    version,
    name,
    description,
    collaborators,
    secretsVal
  });

  return CreatePluginToolSecretResponseSchema.parse(result);
}

export default NextAPI(handler);
