import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { updateApiKeyUsedTime } from './tools';
import type { OpenApiSchema } from '@fastgpt/global/support/openapi/type';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isProVersion } from '../../common/system/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { resolveApiKeyScope } from './utils';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeList } from '@fastgpt/global/core/app/constants';

const ApiKeyAppIdCredentialReg = /^(.+)-([a-fA-F0-9]{24})$/;

/**
 * 解析开放接口 Authorization 中的 APIKey 凭证。
 *
 * `apiKey-appId` 仅用于 OpenAI SDK 兼容，后缀必须是 24 位 ObjectId；
 * 命中时只用真实 APIKey 查库，`parsedAppId` 作为 completions 的 appId 兜底来源。
 */
export function resolveOpenApiCredential(rawCredential: string) {
  const credential = rawCredential.trim();
  const match = credential.match(ApiKeyAppIdCredentialReg);

  if (!match) {
    return {
      apikey: credential,
      parsedAppId: ''
    };
  }

  return {
    apikey: match[1],
    parsedAppId: normalizeEntityId(match[2])
  };
}

/** 校验商业版 API Key 的有效期和用量额度；缺省或 -1 表示不限，0 表示无可用额度，达到或超过上限即拒绝。 */
export function assertOpenApiLimit(openApi: Pick<OpenApiSchema, 'usagePoints' | 'limit'>) {
  if (openApi.limit?.expiredTime && new Date(openApi.limit.expiredTime).getTime() < Date.now()) {
    throw new UserError('API Key is expired');
  }
  const maxUsagePoints = openApi.limit?.maxUsagePoints ?? -1;
  if (maxUsagePoints > -1 && openApi.usagePoints >= maxUsagePoints) {
    throw new UserError('API Key is over usage');
  }
}

export async function authOpenApiKey({
  apikey,
  authApiKey = true,
  authAppApiKey = false
}: {
  apikey: string;
  authApiKey?: boolean;
  authAppApiKey?: boolean;
}) {
  if (!apikey) {
    return Promise.reject(ERROR_ENUM.unAuthApiKey);
  }
  try {
    if (!authApiKey && !authAppApiKey) {
      return Promise.reject(ERROR_ENUM.unAuthApiKey);
    }

    const { apikey: realApiKey, parsedAppId } = resolveOpenApiCredential(apikey);
    const openApi = await injectRepo(OpenApiRepoToken).findByApiKey({ apiKey: realApiKey });
    if (!openApi || openApi.disabled) {
      return Promise.reject(ERROR_ENUM.unAuthApiKey);
    }

    const scope = resolveApiKeyScope(openApi);
    if (scope.type === ApiKeyTypeEnum.app ? !authAppApiKey : !authApiKey) {
      throw ERROR_ENUM.unAuthApiKey;
    }
    // 应用凭证独立于成员 ACL/活跃状态，仅校验同团队归属记录存在；
    // 个人凭证在 active 与非停用转入的 pendingLeave 暂存期间保持可用（直至确认离职置 disabled: true / status: leave），
    // 手动停用（含停用后转入 pendingLeave）与正式离开（leave）均拒绝。
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const [team, memberExists] = await Promise.all([
      injectRepo(TeamRepoToken).existsActiveById({ id: String(openApi.teamId) }),
      scope.type === ApiKeyTypeEnum.personal
        ? teamMemberRepo.existsActiveOrPendingLeaveByIdAndTeam({
            id: String(openApi.tmbId),
            teamId: String(openApi.teamId)
          })
        : teamMemberRepo.existsByIdAndTeam({
            id: String(openApi.tmbId),
            teamId: String(openApi.teamId)
          })
    ]);
    if (!team || !memberExists) throw ERROR_ENUM.unAuthApiKey;

    if (isProVersion()) {
      assertOpenApiLimit(openApi);
    }

    updateApiKeyUsedTime(openApi._id);

    return {
      apikey: realApiKey,
      apiKeyId: String(openApi._id),
      teamId: String(openApi.teamId),
      tmbId: String(openApi.tmbId),
      apiKeyType: scope.type,
      boundAppId: scope.type === ApiKeyTypeEnum.app ? scope.appId : undefined,
      legacyAppId: scope.type === ApiKeyTypeEnum.app ? scope.appId : (scope.defaultAppId ?? ''),
      parsedAppId,
      authProxy: scope.type === ApiKeyTypeEnum.personal && !!openApi.authProxy,
      sourceName: openApi.name
    };
  } catch (error) {
    return Promise.reject(error);
  }
}

/** 应用 Key 的绑定是唯一目标；忽略调用方 appId/SDK 后缀，只校验绑定应用及团队，不授予成员 ACL。 */
export const getAppByApiKey = async ({
  teamId,
  boundAppId
}: {
  teamId: string;
  boundAppId?: string;
}) => {
  if (!boundAppId) throw AppErrEnum.unAuthApp;
  const app = await injectRepo(AppRepoToken).findActiveById({
    id: boundAppId,
    teamId
  });
  if (!app || !AppTypeList.includes(app.type)) throw AppErrEnum.unExist;
  return app;
};
