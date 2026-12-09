import { z } from 'zod';
import {
  OAUTH_CODE_CHALLENGE_METHOD_S256,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE,
  OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE
} from './constants';

export const OAuthGrantTypeEnum = z.enum([
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN
]);
export type OAuthGrantType = z.infer<typeof OAuthGrantTypeEnum>;

export const OAuthResponseTypeEnum = z.enum([OAUTH_RESPONSE_TYPE_CODE]);
export const OAuthTokenEndpointAuthMethodEnum = z.enum([OAUTH_TOKEN_ENDPOINT_AUTH_METHOD_NONE]);
export const OAuthCodeChallengeMethodEnum = z.enum([OAUTH_CODE_CHALLENGE_METHOD_S256]);

const OAuthClientTrustLevelEnum = z.enum(['first_party', 'third_party']);
export type OAuthClientTrustLevel = z.infer<typeof OAuthClientTrustLevelEnum>;

/** RFC 6749 state（可打印非空白 ASCII，不做 trim 避免破坏客户端回比）。 */
export const OAuthStateSchema = z
  .string()
  .min(8)
  .max(256)
  .regex(/^[\x21-\x7e]{8,256}$/)
  .meta({ description: '客户端生成的防 CSRF 随机 state' });

/** RFC 7636 PKCE S256 code_challenge（SHA-256 base64url 固定 43 字符）。 */
export const OAuthCodeChallengeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .meta({ description: 'PKCE S256 code_challenge（43 位 base64url）' });

/** RFC 7636 PKCE code_verifier 明文（43-128 位 unreserved 字符）。 */
export const OAuthCodeVerifierSchema = z
  .string()
  .regex(/^[A-Za-z0-9._~-]{43,128}$/)
  .meta({ description: 'PKCE code_verifier 明文' });

export const OAuthScopeStringSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9:_-]+$/)
  .meta({ description: 'OAuth 授权 Scope 标识' });

/** 持久化在账号 SessionData 上的 OAuth 归属元数据，支持多客户端识别与后续按应用管理/吊销。 */
export const OAuthSessionMetadataSchema = z.object({
  clientId: z.string().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  source: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .meta({ description: '客户端来源标识，如 cli / desktop / ide / mcp' }),
  scopes: z
    .array(OAuthScopeStringSchema)
    .min(1)
    .max(32)
    .optional()
    .meta({ description: '本次 OAuth 授予的权限 Scope 列表' })
});
export type OAuthSessionMetadata = z.infer<typeof OAuthSessionMetadataSchema>;

/** 授权页展示用的公开客户端元数据，禁止包含任何客户端密钥。 */
export const OAuthPublicClientInfoSchema = z.object({
  clientId: z.string().min(1).max(64).meta({ description: '客户端 ID' }),
  name: z.string().min(1).max(64).meta({ description: '客户端展示名称' }),
  description: z.string().max(256).optional().meta({ description: '客户端简短说明' }),
  icon: z.string().max(256).optional().meta({ description: '客户端图标地址或标识' }),
  trustLevel: OAuthClientTrustLevelEnum.meta({ description: '客户端信任级别：官方或第三方生态' }),
  source: z.string().min(1).max(64).meta({ description: '客户端来源标识' })
});
export type OAuthPublicClientInfo = z.infer<typeof OAuthPublicClientInfoSchema>;

/** 授权页展示用的当前已登录账号摘要。 */
export const OAuthUserSummarySchema = z.object({
  username: z.string().min(1).meta({ description: '当前登录用户名' }),
  avatar: z.string().optional().meta({ description: '当前登录用户头像' })
});
export type OAuthUserSummary = z.infer<typeof OAuthUserSummarySchema>;
