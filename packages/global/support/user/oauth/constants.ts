/** FastGPT OAuth 2.0 协议常量与默认安全参数。 */
export const OAUTH_PROTOCOL_API_PATH = '/oauth';
export const OAUTH_BROWSER_API_PATH = '/support/user/account/session/oauth';
export const OAUTH_WELL_KNOWN_PATH = '/.well-known/oauth-authorization-server';

export const OAUTH_GRANT_TYPE_AUTHORIZATION_CODE = 'authorization_code';
export const OAUTH_GRANT_TYPE_DEVICE_CODE = 'urn:ietf:params:oauth:grant-type:device_code';
export const OAUTH_GRANT_TYPE_REFRESH_TOKEN = 'refresh_token';

export const OAUTH_RESPONSE_TYPE_CODE = 'code';
export const OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE = 'none';
export const OAUTH_CODE_CHALLENGE_METHOD_S256 = 'S256';

/** 一期整账号平级权限 Scope；后续生态细粒度权限可在此数组和客户端注册表中平滑扩展。 */
export const OAUTH_DEFAULT_SCOPE = 'account:full';
export const OAUTH_SUPPORTED_SCOPES = [OAUTH_DEFAULT_SCOPE] as const;

export const OAUTH_CODE_TTL_SECONDS = 60;
export const OAUTH_DEVICE_TTL_SECONDS = 600;
/** 设备码逻辑过期后在 Redis 中的额外保留时长（须大于最大轮询间隔 30s），确保客户端自然跨越到期后轮询仍返回 RFC 8628 §3.5 expired_token。 */
export const OAUTH_DEVICE_EXPIRED_RETENTION_SECONDS = 60;
export const OAUTH_DEVICE_POLL_INTERVAL_SECONDS = 5;
export const OAUTH_DEVICE_SLOW_DOWN_INCREMENT_SECONDS = 5;
export const OAUTH_DEVICE_MAX_POLL_INTERVAL_SECONDS = 30;

/** 去除 0/O/1/I 易混淆字符的 32 字符集（32^8 ≈ 1.1e12 组合空间）。 */
export const OAUTH_USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const OAUTH_USER_CODE_LENGTH = 8;

/** 一期内建官方 CLI 客户端标识；预留给客户端注册表和会话归属元数据。 */
export const OAUTH_CLI_CLIENT_ID = 'fastgpt-cli';
export const OAUTH_CLI_SOURCE = 'cli';
