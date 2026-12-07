import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { withTeamLock } from '@fastgpt/service/support/user/lock';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { OpenApiErrEnum } from '@fastgpt/global/common/error/code/openapi';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { TeamApikeyCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  type AuditResourceType,
  buildAppAuditResource,
  buildEntityAuditResource
} from '@fastgpt/global/support/user/audit/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { logInstanceConfigRead } from '@fastgpt/service/common/system/migrationCoverageLog';
import { openApiTagService } from '@fastgpt/service/support/openapi/tag/service';
import {
  CreateApiKeyBodySchema,
  CreateApiKeyResponseSchema,
  type CreateApiKeyBodyType,
  type CreateApiKeyResponseType
} from '@fastgpt/global/openapi/support/openapi/api';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { AppTypeList } from '@fastgpt/global/core/app/constants';

export async function handler(
  req: ApiRequestProps<CreateApiKeyBodyType>
): Promise<CreateApiKeyResponseType> {
  const {
    name,
    type = ApiKeyTypeEnum.personal,
    appId,
    limit,
    authProxy = false,
    tags
  } = parseApiInput({
    req,
    bodySchema: CreateApiKeyBodySchema
  }).body;
  /** 权限复查、额度统计和写入同处团队锁内，不能在交接完成后再创建归属离职者的 Key。 */
  const createKey = async () => {
    const { teamId, tmbId, permission } = await authUserPer({
      req,
      authToken: true,
      // 应用 Key 由应用管理员授权创建；团队创建权限只限制个人密钥。
      per: type === ApiKeyTypeEnum.personal ? TeamApikeyCreatePermissionVal : undefined
    });

    if (authProxy && !permission.isOwner) {
      return Promise.reject(TeamErrEnum.unPermission);
    }

    let boundAppId: string | undefined;
    let boundAppResource: AuditResourceType | undefined;
    if (type === ApiKeyTypeEnum.app) {
      const { app } = await authAppByTmbId({ appId: appId!, tmbId, per: ManagePermissionVal });
      if (!AppTypeList.includes(app.type)) throw OpenApiErrEnum.unAuth;
      boundAppId = String(app._id);
      boundAppResource = buildAppAuditResource(app);
    }

    const openApiRepo = injectRepo(OpenApiRepoToken);
    const count = await openApiRepo.countForCreateQuota({
      teamId,
      type,
      ...(type === ApiKeyTypeEnum.app ? { appId: boundAppId! } : { tmbId, excludeDisabled: true })
    });

    // 应用固定按每个应用 100 个计数，与成员个人密钥的实例配置额度互不占用。
    const maxCount =
      type === ApiKeyTypeEnum.app ? 100 : getSystemInstanceConfig().auth.openApiKeyMaxCount;
    if (type !== ApiKeyTypeEnum.app) {
      logInstanceConfigRead({
        callsite: 'runtime.app.openapi.create',
        fields: [{ path: 'auth.openApiKeyMaxCount', value: maxCount }]
      });
    }
    if (count >= maxCount) {
      return Promise.reject(OpenApiErrEnum.exceedLimit);
    }

    const nanoid = getNanoid(Math.floor(Math.random() * 14) + 52);
    const configuredPrefix = getSystemInstanceConfig().site.openApiPrefix.trim();
    logInstanceConfigRead({
      callsite: 'runtime.app.openapi.create',
      fields: [{ path: 'site.openApiPrefix', value: configuredPrefix }]
    });
    const apiKey = `${configuredPrefix || 'fastgpt'}-${nanoid}`;
    const tagIds = tags
      ? await openApiTagService.validateTags({
          teamId,
          tmbId,
          tags
        })
      : [];

    const key = await openApiRepo.create({
      data: {
        teamId,
        tmbId,
        type,
        ...(boundAppId ? { appId: boundAppId } : {}),
        apiKey,
        authProxy,
        name,
        tagIds,
        ...(limit ? { limit } : {})
      }
    });

    (async () => {
      const resources = [
        buildEntityAuditResource({
          type: AuditResourceTypeEnum.apiKey,
          id: key._id,
          name
        }),
        boundAppResource
      ].filter((item): item is AuditResourceType => Boolean(item));
      addAuditLog({
        tmbId,
        teamId,
        event: AuditEventEnum.CREATE_API_KEY,
        resources,
        params: {
          keyName: name,
          keyId: String(key._id),
          keyType: type,
          ...(boundAppId ? { appId: boundAppId } : {})
        }
      });
    })();

    return CreateApiKeyResponseSchema.parse(apiKey);
  };
  const { teamId } = await parseHeaderCert({ req, authToken: true });
  // 个人 Key 与应用 Key 共用团队锁，防止离职批量停用/交接完成后并发落库漏停或归属离职者。
  return withTeamLock(teamId, createKey);
}

export default NextAPI(handler);
