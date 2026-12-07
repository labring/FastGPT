import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { authOpenApiKeyCrud } from '@fastgpt/service/support/permission/auth/openapi';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  type AuditResourceType,
  buildAppAuditResource,
  buildEntityAuditResource
} from '@fastgpt/global/support/user/audit/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  DeleteApiKeyQuerySchema,
  DeleteApiKeyResponseSchema,
  type DeleteApiKeyQueryType,
  type DeleteApiKeyResponseType
} from '@fastgpt/global/openapi/support/openapi/api';
import { resolveApiKeyScope } from '@fastgpt/service/support/openapi/utils';

async function handler(
  req: ApiRequestProps<Record<string, never>, DeleteApiKeyQueryType>
): Promise<DeleteApiKeyResponseType> {
  const { id } = parseApiInput({
    req,
    querySchema: DeleteApiKeyQuerySchema
  }).query;

  if (!id) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  const { tmbId, teamId, openapi, app } = await authOpenApiKeyCrud({
    req,
    authToken: true,
    id
  });

  const scope = resolveApiKeyScope(openapi);
  (async () => {
    const resources = [
      buildEntityAuditResource({
        type: AuditResourceTypeEnum.apiKey,
        id: openapi._id,
        name: openapi.name,
        deleted: true
      }),
      ...('appId' in scope && scope.appId
        ? [
            app
              ? buildAppAuditResource(app)
              : buildEntityAuditResource({ type: AuditResourceTypeEnum.app, id: scope.appId })
          ]
        : [])
    ].filter((item): item is AuditResourceType => Boolean(item));
    addAuditLog({
      tmbId,
      teamId,
      event: AuditEventEnum.DELETE_API_KEY,
      resources,
      params: {
        keyName: openapi.name,
        keyId: String(openapi._id),
        keyType: scope.type,
        ...('appId' in scope ? { appId: scope.appId } : {})
      }
    });
  })();

  await injectRepo(OpenApiRepoToken).deleteById({ id, teamId });

  return DeleteApiKeyResponseSchema.parse(undefined);
}

export default NextAPI(handler);
