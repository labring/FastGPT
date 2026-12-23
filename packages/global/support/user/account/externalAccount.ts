/** SaaS 企业微信 OAuth 专用外部认证源标识，与私有化 sso-service 的 `wecom` 隔离。 */
export const WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE = 'wecom-saas';

/** 内置非 SSO 外部认证源标识（SaaS 第三方登录，不允许被 SSO 登录或同步接口占用）。 */
export const BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPES = [
  'wechat',
  'github',
  'google',
  'microsoft',
  WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE
] as const;

export type BuiltInNonSsoExternalAccountType =
  (typeof BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPES)[number];

/** 当 sso-service 或自定义 SSO 未返回 type 时的缺省绑定类型。 */
export const DEFAULT_SSO_EXTERNAL_ACCOUNT_TYPE = 'sso';

/** 外部认证源标识最大长度（与未来 OceanBase VARCHAR(64) 对齐）。 */
export const EXTERNAL_ACCOUNT_TYPE_MAX_LENGTH = 64;

const BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPE_SET: ReadonlySet<string> = new Set(
  BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPES
);

/** 归一化外部认证源标识：去空白且校验 1..64 字符长度，非法返回 undefined。 */
export const normalizeExternalAccountType = (rawType?: string | null): string | undefined => {
  if (typeof rawType !== 'string') return undefined;
  const trimmed = rawType.trim();
  if (!trimmed || trimmed.length > EXTERNAL_ACCOUNT_TYPE_MAX_LENGTH) return undefined;
  return trimmed;
};

/** 判断 type 是否为明确保留给 SaaS 第三方登录的非 SSO 外部源。 */
export const isBuiltInNonSsoExternalAccountType = (type: string): boolean => {
  const normalized = normalizeExternalAccountType(type);
  return normalized !== undefined && BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPE_SET.has(normalized);
};

/**
 * 解析 SSO 登录或同步接口返回的外部认证源 type。
 * - 未传或空白时缺省为 `'sso'`（兼容尚未升级的 sso-service 或自定义 SSO）；
 * - 允许 `'wecom'`、`'feishu'`、`'dingtalk'`、`'ldap'` 等私有化 SSO provider type；
 * - 显式传入非法值（超长、非字符串）或保留的非 SSO 类型（`wechat` / `github` / `google` / `microsoft` / `wecom-saas`）时返回 undefined，交由调用方拒绝。
 */
export const resolveSsoExternalAccountType = (rawType?: string | null): string | undefined => {
  if (rawType === undefined || rawType === null) {
    return DEFAULT_SSO_EXTERNAL_ACCOUNT_TYPE;
  }
  if (typeof rawType !== 'string') return undefined;
  const trimmed = rawType.trim();
  if (!trimmed) return DEFAULT_SSO_EXTERNAL_ACCOUNT_TYPE;
  if (trimmed.length > EXTERNAL_ACCOUNT_TYPE_MAX_LENGTH) return undefined;
  if (BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPE_SET.has(trimmed)) return undefined;
  return trimmed;
};

/**
 * 判断外部绑定记录的 `type` 是否属于 SSO 体系。
 * - `wechat` / `github` / `google` / `microsoft` / `wecom-saas` 恒为 false；
 * - 其余合法类型（含 `'sso'`、`'wecom'`、`'feishu'`、`'dingtalk'`、`'ldap'`、`'oauth2'` 及自定义 provider type）视为 SSO。
 */
export const isSsoExternalAccountType = (type: string): boolean => {
  const normalized = normalizeExternalAccountType(type);
  if (!normalized) return false;
  return !BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPE_SET.has(normalized);
};
