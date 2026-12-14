import { createHash, timingSafeEqual } from 'node:crypto';
import { marketplaceEnv } from '@/env';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';

export const AUTH_TOKEN = marketplaceEnv.AUTH_TOKEN;
export const COMMUNITY_AUTH_TOKEN = marketplaceEnv.COMMUNITY_AUTH_TOKEN;

export type MarketplaceTokenIdentity = {
  source: typeof MarketplaceOfficialSource | typeof MarketplaceCommunitySource;
};

const getAuthorizationToken = (authorization: string | string[] | undefined) => {
  const rawAuthorization = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!rawAuthorization) return undefined;
  // 按 RFC 9110 鉴权方案大小写不敏感地剥离 Bearer 前缀。
  return /^bearer /i.test(rawAuthorization) ? rawAuthorization.slice(7) : rawAuthorization;
};

/**
 * 恒定时间比对两个令牌：先做 SHA-256 摘要统一长度再用 timingSafeEqual，避免泄露令牌内容或长度。
 */
const isTokenMatch = (actual: string | undefined, expected: string | undefined): boolean => {
  if (!actual || !expected) return false;
  const actualDigest = createHash('sha256').update(actual).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualDigest, expectedDigest);
};

/**
 * 解析提交插件使用的 marketplace token。
 * official token 只能产生 official 插件，community token 只能产生 community 插件。
 */
export const authenticateSubmitToken = (
  authorization: string | string[] | undefined
): MarketplaceTokenIdentity | null => {
  const token = getAuthorizationToken(authorization);

  if (isTokenMatch(token, AUTH_TOKEN)) {
    return {
      source: MarketplaceOfficialSource
    };
  }

  if (isTokenMatch(token, COMMUNITY_AUTH_TOKEN)) {
    return {
      source: MarketplaceCommunitySource
    };
  }

  return null;
};

/**
 * 校验 official token。删除、管理台查询及缓存刷新等接口只允许 official token 调用；未配置 AUTH_TOKEN 时默认拒绝（fail-closed）。
 */
export const isOfficialToken = (authorization: string | string[] | undefined) => {
  const token = getAuthorizationToken(authorization);
  return isTokenMatch(token, AUTH_TOKEN);
};
