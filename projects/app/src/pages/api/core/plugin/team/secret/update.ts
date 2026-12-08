import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  PluginToolSecretListItemSchema,
  UpdatePluginToolSecretBodySchema,
  type PluginToolSecretListItemType,
  type UpdatePluginToolSecretBodyType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { updatePluginToolSecret } from '@fastgpt/service/core/plugin/secret/orchestration';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

async function handler(
  req: ApiRequestProps<UpdatePluginToolSecretBodyType>
): Promise<PluginToolSecretListItemType> {
  const {
    body: { id, version, name, description, collaborators, secretsVal }
  } = parseApiInput({
    req,
    bodySchema: UpdatePluginToolSecretBodySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  const result = await updatePluginToolSecret({
    teamId,
    tmbId,
    id,
    version,
    name,
    description,
    collaborators,
    secretsVal
  });

  return PluginToolSecretListItemSchema.parse(result);
}

export default NextAPI(handler);
