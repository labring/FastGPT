import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import type { WhoamiResponseType } from '@fastgpt/global/openapi/support/user/account/whoami/api';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { OpenApiSchema } from '@fastgpt/global/support/openapi/type';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  TeamPermission,
  TeamPermissionSummarySchema
} from '@fastgpt/global/support/permission/user/controller';
import { isUserStatusAllowedForAuth } from '@fastgpt/global/support/user/utils';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { getAppByApiKey } from '../../../openapi/auth';
import { resolveApiKeyScope } from '../../../openapi/utils';
import type { AuthResponseType } from '../../../permission/type';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { getTmbInfoByTmbId } from '../../team/controller';

/**
 * 根据已解析的认证凭据查询当前调用主体的完整身份、所属团队、权限摘要与限额信息。
 *
 * 按凭据类型分三条分支处理：
 * - `token`：严格校验会话对应的团队成员仍处于 active 且未被禁止；不回退到其他团队，避免跨团队错配。
 * - `apikey` + `personal`：校验归属用户与团队成员仍有效，并继承成员的团队权限摘要。
 * - `apikey` + `app`：仅校验绑定应用未删除及所属团队/成员记录存在，不要求创建者仍为 active，权限固定为 `null`。
 */
export async function getWhoamiDetail({
  certificate
}: {
  certificate: Omit<AuthResponseType, 'permission'>;
}): Promise<WhoamiResponseType> {
  // 历史库记录的 role 可能是旧值或空值，统一收窄为 owner 或 null，避免响应校验失败。
  const normalizeTeamMemberRole = (role: unknown): TeamMemberRoleEnum | null =>
    role === TeamMemberRoleEnum.owner ? TeamMemberRoleEnum.owner : null;

  // OpenApiRepository 返回明文 apiKey，必须在此显式脱敏，绝不返回明文 API Key。
  const maskApiKey = (apiKey: string) => `******${apiKey.slice(-4)}`;

  const formatApiKeyLimit = (
    apiKeyDoc: Pick<OpenApiSchema, 'usagePoints' | 'limit'>
  ): {
    expiredTime: string | null;
    maxUsagePoints: number;
    usagePoints: number;
    remainingPoints: number | null;
  } => {
    const maxUsagePoints = apiKeyDoc.limit?.maxUsagePoints ?? -1;
    const usagePoints = apiKeyDoc.usagePoints ?? 0;
    const remainingPoints = maxUsagePoints < 0 ? null : Math.max(0, maxUsagePoints - usagePoints);
    const expiredTime = apiKeyDoc.limit?.expiredTime
      ? new Date(apiKeyDoc.limit.expiredTime).toISOString()
      : null;

    return {
      expiredTime,
      maxUsagePoints,
      usagePoints,
      remainingPoints
    };
  };

  // 仅将成员或团队失效（unAuthTeam）视为归属无效返回 null；数据库等基础设施异常必须原样上抛，避免误转为 401。
  const loadActiveTmbInfo = async (tmbId: string) => {
    if (!tmbId) return null;
    try {
      return await getTmbInfoByTmbId({ tmbId });
    } catch (error) {
      if (error === TeamErrEnum.unAuthTeam) return null;
      throw error;
    }
  };

  if (certificate.authType === AuthUserTypeEnum.token) {
    // 1. 直接复用 parseHeaderCert 已验证并附带的会话生命周期，不重复查 Redis。
    const lifecycle = certificate.session;
    if (!lifecycle) {
      throw SessionErrEnum.accessInvalid;
    }

    const expiresAt = lifecycle.refreshExpiresAt;

    // 2. 严格校验当前会话绑定的用户与团队成员，不使用 getUserFallbackTeam 静默切换团队。
    const [user, tmb] = await Promise.all([
      injectRepo(UserRepoToken).findIdentityStatusById({ id: certificate.userId }),
      loadActiveTmbInfo(certificate.tmbId)
    ]);

    if (!user || !isUserStatusAllowedForAuth(user.status)) throw TeamErrEnum.userForbidden;
    if (!tmb || tmb.teamId !== certificate.teamId) throw TeamErrEnum.unAuthTeam;

    // 3. Root 会话按团队所有者权限返回摘要，普通用户保留成员自身权限。
    const effectivePermission = certificate.isRoot
      ? new TeamPermission({ isOwner: true })
      : tmb.permission;

    return {
      authType: AuthUserTypeEnum.token,
      user: {
        userId: String(user._id),
        username: user.username,
        avatar: tmb.avatar
      },
      team: {
        teamId: tmb.teamId,
        teamName: tmb.teamName,
        tmbId: tmb.tmbId,
        role: normalizeTeamMemberRole(tmb.role),
        permission: TeamPermissionSummarySchema.parse(effectivePermission)
      },
      isRoot: certificate.isRoot,
      session: {
        ...lifecycle,
        expiresAt
      }
    };
  }

  if (certificate.authType === AuthUserTypeEnum.apikey) {
    // 1. 读取 API Key 记录并确定密钥范围（personal / app）。
    if (!certificate.apiKeyId) {
      return Promise.reject(ERROR_ENUM.unAuthApiKey);
    }

    const apiKeyDoc = await injectRepo(OpenApiRepoToken).findById({
      id: certificate.apiKeyId
    });
    if (!apiKeyDoc) {
      return Promise.reject(ERROR_ENUM.unAuthApiKey);
    }

    const apiKeyType = certificate.apiKeyType ?? resolveApiKeyScope(apiKeyDoc).type;

    // 2. 应用 Key 独立于创建者成员的活跃状态与 ACL，但绑定应用和归属团队必须有效。
    if (apiKeyType === ApiKeyTypeEnum.app) {
      const boundApp = await getAppByApiKey({
        teamId: certificate.teamId,
        boundAppId: certificate.boundAppId ?? apiKeyDoc.appId?.toLowerCase()
      });

      const [user, team, tmb] = await Promise.all([
        injectRepo(UserRepoToken).findUsernameById({ id: certificate.userId }),
        injectRepo(TeamRepoToken).findActiveNameById({ id: certificate.teamId }),
        injectRepo(TeamMemberRepoToken).findRoleByIdAndTeam({
          id: String(certificate.tmbId),
          teamId: String(certificate.teamId)
        })
      ]);

      if (!user || !team || !tmb) {
        return Promise.reject(ERROR_ENUM.unAuthApiKey);
      }

      return {
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.app,
        user: {
          userId: String(user._id),
          username: user.username
        },
        team: {
          teamId: String(team._id),
          teamName: team.name,
          tmbId: String(tmb._id),
          role: normalizeTeamMemberRole(tmb.role),
          permission: null
        },
        apiKey: {
          id: apiKeyDoc._id,
          name: apiKeyDoc.name,
          maskedKey: maskApiKey(apiKeyDoc.apiKey),
          boundAppId: String(boundApp._id),
          boundAppName: boundApp.name,
          authProxy: false,
          limit: formatApiKeyLimit(apiKeyDoc)
        }
      };
    }

    // 3. 个人 API Key 依赖创建者成员在当前团队内仍处于有效状态，并继承其团队权限。
    const [user, tmb] = await Promise.all([
      injectRepo(UserRepoToken).findIdentityStatusById({ id: certificate.userId }),
      loadActiveTmbInfo(certificate.tmbId)
    ]);

    if (
      !user ||
      !isUserStatusAllowedForAuth(user.status) ||
      !tmb ||
      tmb.teamId !== certificate.teamId
    ) {
      return Promise.reject(ERROR_ENUM.unAuthApiKey);
    }

    return {
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.personal,
      user: {
        userId: String(user._id),
        username: user.username
      },
      team: {
        teamId: tmb.teamId,
        teamName: tmb.teamName,
        tmbId: tmb.tmbId,
        role: normalizeTeamMemberRole(tmb.role),
        permission: TeamPermissionSummarySchema.parse(tmb.permission)
      },
      apiKey: {
        id: String(apiKeyDoc._id),
        name: apiKeyDoc.name ?? 'Api Key',
        maskedKey: maskApiKey(apiKeyDoc.apiKey ?? ''),
        authProxy: certificate.apiKeyAuthProxy ?? !!apiKeyDoc.authProxy,
        limit: formatApiKeyLimit(apiKeyDoc)
      }
    };
  }

  return Promise.reject(ERROR_ENUM.unAuthorization);
}
