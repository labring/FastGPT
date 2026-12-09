import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';
import type { NodeHttpRequest } from '../../../types/http';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { MongoUser } from '../schema';
import { MongoTeam } from '../team/teamSchema';
import { MongoTeamMember } from '../team/teamMemberSchema';
import { assertUserCanLogin } from '../account/cancellation/guard';
import { withUserLock } from '../lock';
import { createUserSession } from '../session';
import { BuiltInOAuthClientRegistry } from './clients';
import { OAuthService, type VerifyOAuthAccountFn } from './service';

export const oauthGrantCache = new OAuthGrantCache();
export const builtInOAuthClientRegistry = new BuiltInOAuthClientRegistry();

/** 复核当前账号、活跃团队成员及注销状态，阻断禁用/踢出团队后的窗口期越权。 */
export const verifyOAuthAccount: VerifyOAuthAccountFn = async ({
  userId,
  teamId,
  tmbId,
  isRoot
}) => {
  const [user, member, team] = await Promise.all([
    MongoUser.findById(userId, 'username status').lean(),
    MongoTeamMember.findOne(
      {
        _id: tmbId,
        userId,
        teamId,
        status: TeamMemberStatusEnum.active
      },
      '_id avatar'
    ).lean(),
    MongoTeam.findOne({ _id: teamId, deleteTime: null }, '_id').lean()
  ]);

  if (
    !user ||
    user.status === UserStatusEnum.forbidden ||
    !member ||
    !team ||
    (isRoot && user.username !== 'root')
  ) {
    return null;
  }

  if (!isRoot) {
    try {
      await assertUserCanLogin(userId);
    } catch {
      return null;
    }
  }

  return {
    username: user.username,
    ...(member.avatar ? { avatar: member.avatar } : {})
  };
};

export const oauthService = new OAuthService({
  grantCache: oauthGrantCache,
  clientRegistry: builtInOAuthClientRegistry,
  verifyAccount: verifyOAuthAccount,
  createSession: createUserSession,
  withUserLock
});

const readFirstHeaderValue = (req: NodeHttpRequest, name: string): string | undefined => {
  const value = req.headers?.[name];
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(',')[0]?.trim();
  return first || undefined;
};

const normalizeSubRoute = (raw?: string): string => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
};

/**
 * 解析面向外部浏览器/CLI 的 FastGPT 公开根地址（含子路径 NEXT_PUBLIC_BASE_URL）。
 * 优先采用系统配置的 site.publicUrl；未配置时根据反向代理头或 Host 推导。
 */
export const resolveOAuthPublicBaseUrl = (req: NodeHttpRequest): string => {
  const subRoute = normalizeSubRoute(process.env.NEXT_PUBLIC_BASE_URL);
  const configured = getSystemInstanceConfig().site.publicUrl?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const basePath = parsed.pathname.replace(/\/+$/, '');
        const finalPath =
          subRoute && !basePath.endsWith(subRoute) ? `${basePath}${subRoute}` : basePath;
        return `${parsed.origin}${finalPath}`;
      }
    } catch {
      // 忽略异常配置，回退到请求头推导。
    }
  }

  const forwardedProto = readFirstHeaderValue(req, 'x-forwarded-proto');
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : (req.socket as { encrypted?: boolean } | undefined)?.encrypted
        ? 'https'
        : 'http';
  const host = readFirstHeaderValue(req, 'x-forwarded-host') ?? readFirstHeaderValue(req, 'host');
  if (host) {
    try {
      const parsed = new URL(`${proto}://${host}${subRoute}`);
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      // 回退本机默认地址。
    }
  }

  return `http://localhost:3000${subRoute}`;
};
