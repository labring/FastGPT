import { z } from 'zod';
import {
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN,
  OAUTH_RESPONSE_TYPE_CODE
} from '../../../../../support/user/oauth/constants';
import {
  OAuthCodeChallengeMethodEnum,
  OAuthCodeChallengeSchema,
  OAuthCodeVerifierSchema,
  OAuthGrantTypeEnum,
  OAuthPublicClientInfoSchema,
  OAuthResponseTypeEnum,
  OAuthScopeStringSchema,
  OAuthStateSchema,
  OAuthTokenEndpointAuthMethodEnum,
  OAuthUserSummarySchema
} from '../../../../../support/user/oauth/type';
import { SessionLifecycleSchema } from '../../../../../support/user/session/type';

/* ============================================================================
 * API: RFC 8414 OAuth 2.0 授权服务器元数据发现
 * Route: GET /.well-known/oauth-authorization-server（重写至 /api/oauth/wellKnown）
 * Method: GET
 * Description: 输出标准 RFC 8414 平铺 JSON 元数据，供 CLI 及标准 OAuth 2.0 客户端自动发现端点。
 * Tags: ['用户账号']
 * ============================================================================ */
export const OAuthMetadataResponseSchema = z.object({
  issuer: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn',
    description: 'OAuth 颁发者根地址'
  }),
  authorization_endpoint: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/oauth/authorize',
    description: '浏览器授权确认页地址'
  }),
  token_endpoint: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/api/oauth/token',
    description: '标准 OAuth 2.0 换票与续约端点'
  }),
  device_authorization_endpoint: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/api/oauth/device/code',
    description: 'RFC 8628 Device Code 发起端点'
  }),
  response_types_supported: z.array(OAuthResponseTypeEnum).meta({
    description: '支持的 OAuth response_type 列表（RFC 8414 必填）'
  }),
  grant_types_supported: z.array(OAuthGrantTypeEnum).meta({
    description: '支持的 OAuth Grant 类型列表'
  }),
  token_endpoint_auth_methods_supported: z.array(OAuthTokenEndpointAuthMethodEnum).meta({
    description: '换票端点支持的客户端认证方式列表（公共原生客户端为 none）'
  }),
  code_challenge_methods_supported: z.array(OAuthCodeChallengeMethodEnum).meta({
    description: '支持的 PKCE Challenge 摘要算法列表'
  }),
  scopes_supported: z.array(OAuthScopeStringSchema).meta({
    description: '支持的 OAuth 权限 Scope 列表'
  })
});
export type OAuthMetadataResponse = z.infer<typeof OAuthMetadataResponseSchema>;

/* ============================================================================
 * API: 浏览器授权页 BFF — 查询 / 批准 Loopback PKCE 授权
 * Routes:
 *   GET  /api/support/user/account/session/oauth/authorize
 *   POST /api/support/user/account/session/oauth/authorize/approve
 * ============================================================================ */
export const GetOAuthAuthorizeQuerySchema = z.object({
  client_id: z.string().trim().min(1).max(64).meta({
    example: 'fastgpt-cli',
    description: 'OAuth 客户端 ID'
  }),
  redirect_uri: z.string().trim().min(1).max(2048).meta({
    example: 'http://127.0.0.1:54321/callback',
    description: '授权回调地址'
  }),
  response_type: z.literal(OAUTH_RESPONSE_TYPE_CODE).meta({
    example: 'code',
    description: '响应类型，仅支持 code'
  }),
  state: OAuthStateSchema,
  code_challenge: OAuthCodeChallengeSchema,
  code_challenge_method: OAuthCodeChallengeMethodEnum.meta({
    example: 'S256',
    description: 'PKCE 摘要方式，仅支持 S256'
  }),
  scope: z.string().trim().max(256).optional().meta({
    example: 'account:full',
    description: '空格分隔的授权 Scope（可选，默认使用客户端默认 Scope）'
  })
});
export type GetOAuthAuthorizeQuery = z.infer<typeof GetOAuthAuthorizeQuerySchema>;

export const GetOAuthAuthorizeResponseSchema = z.object({
  client: OAuthPublicClientInfoSchema,
  user: OAuthUserSummarySchema,
  scopes: z.array(OAuthScopeStringSchema).meta({ description: '本次待授予的 Scope 列表' })
});
export type GetOAuthAuthorizeResponse = z.infer<typeof GetOAuthAuthorizeResponseSchema>;

export const ApproveOAuthAuthorizeResponseSchema = z.object({
  redirectTo: z.string().url().meta({
    example: 'http://127.0.0.1:54321/callback?code=fgac_xxx&state=xxx',
    description: '携带一次性授权码和 state 的回调地址'
  })
});
export type ApproveOAuthAuthorizeResponse = z.infer<typeof ApproveOAuthAuthorizeResponseSchema>;

/* ============================================================================
 * API: RFC 8628 Device Authorization Endpoint
 * Route: POST /api/oauth/device/code
 * Method: POST (application/x-www-form-urlencoded 或 application/json)
 * ============================================================================ */
export const CreateOAuthDeviceCodeBodySchema = z.object({
  client_id: z.string().trim().min(1).max(64).meta({
    example: 'fastgpt-cli',
    description: 'OAuth 客户端 ID'
  }),
  scope: z.string().trim().max(256).optional().meta({
    example: 'account:full',
    description: '可选授权 Scope'
  })
});
export type CreateOAuthDeviceCodeBody = z.infer<typeof CreateOAuthDeviceCodeBodySchema>;

export const CreateOAuthDeviceCodeResponseSchema = z.object({
  device_code: z.string().min(1).meta({ description: '客户端轮询换票使用的设备码' }),
  user_code: z.string().min(1).meta({
    example: 'K7M2-P9QX',
    description: '终端展示给用户在浏览器核对的 8 位授权码'
  }),
  verification_uri: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/oauth/device',
    description: '浏览器设备授权页地址'
  }),
  verification_uri_complete: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/oauth/device?user_code=K7M2-P9QX',
    description: '预填 user_code 的完整浏览器设备授权链接'
  }),
  expires_in: z.int().positive().meta({
    example: 600,
    description: '设备码有效期（秒）'
  }),
  interval: z.int().positive().meta({
    example: 5,
    description: '建议最小轮询间隔（秒）'
  })
});
export type CreateOAuthDeviceCodeResponse = z.infer<typeof CreateOAuthDeviceCodeResponseSchema>;

/* ============================================================================
 * API: 浏览器授权页 BFF — 查询 / 批准 Device Code 授权
 * Routes:
 *   GET  /api/support/user/account/session/oauth/device
 *   POST /api/support/user/account/session/oauth/device/approve
 * ============================================================================ */
export const GetOAuthDeviceQuerySchema = z.object({
  user_code: z.string().trim().min(1).max(32).meta({
    example: 'K7M2-P9QX',
    description: '终端显示的 8 位授权码（可带连字符或不区分大小写）'
  })
});
export type GetOAuthDeviceQuery = z.infer<typeof GetOAuthDeviceQuerySchema>;

export const GetOAuthDeviceResponseSchema = z.object({
  user_code: z.string().min(1).meta({
    example: 'K7M2-P9QX',
    description: '格式化后的 8 位授权码'
  }),
  client: OAuthPublicClientInfoSchema,
  user: OAuthUserSummarySchema,
  scopes: z.array(OAuthScopeStringSchema).meta({ description: '本次待授予的 Scope 列表' }),
  expiresIn: z.int().nonnegative().meta({ description: '剩余有效时间（秒）' })
});
export type GetOAuthDeviceResponse = z.infer<typeof GetOAuthDeviceResponseSchema>;

export const ApproveOAuthDeviceBodySchema = GetOAuthDeviceQuerySchema;
export type ApproveOAuthDeviceBody = z.infer<typeof ApproveOAuthDeviceBodySchema>;

/* ============================================================================
 * API: RFC 6749 / RFC 8628 Token Endpoint
 * Route: POST /api/oauth/token
 * Method: POST (application/x-www-form-urlencoded 或 application/json)
 * Description: 标准 OAuth 2.0 换票与刷新端点，支持 authorization_code / device_code / refresh_token，
 *              禁止浏览器 Cookie/Origin 调用且不下发 Set-Cookie，返回 RFC 6749 §5.1 平铺 JSON。
 * ============================================================================ */
const ExchangeOAuthAuthorizationCodeBodySchema = z.object({
  grant_type: z.literal(OAUTH_GRANT_TYPE_AUTHORIZATION_CODE),
  client_id: z.string().trim().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  code: z.string().trim().min(1).max(256).meta({ description: '一次性授权码' }),
  redirect_uri: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .meta({ description: '与授权阶段一致的回调地址' }),
  code_verifier: OAuthCodeVerifierSchema
});

const ExchangeOAuthDeviceCodeBodySchema = z.object({
  grant_type: z.literal(OAUTH_GRANT_TYPE_DEVICE_CODE),
  client_id: z.string().trim().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  device_code: z.string().trim().min(1).max(256).meta({ description: '设备码' })
});

const ExchangeOAuthRefreshTokenBodySchema = z.object({
  grant_type: z.literal(OAUTH_GRANT_TYPE_REFRESH_TOKEN),
  client_id: z.string().trim().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  refresh_token: z.string().trim().min(1).max(256).meta({ description: '已颁发的 Refresh Token' }),
  scope: z.string().trim().max(256).optional().meta({
    example: 'account:full',
    description: '可选刷新 Scope（RFC 6749 §6；不得超出原授权范围，省略时沿用原授权范围）'
  })
});

export const ExchangeOAuthTokenBodySchema = z.discriminatedUnion('grant_type', [
  ExchangeOAuthAuthorizationCodeBodySchema,
  ExchangeOAuthDeviceCodeBodySchema,
  ExchangeOAuthRefreshTokenBodySchema
]);
export type ExchangeOAuthTokenBody = z.infer<typeof ExchangeOAuthTokenBodySchema>;

/** RFC 6749 §5.1 标准平铺响应，附带可选 session 生命周期扩展字段供原生客户端同步预刷新窗口。 */
export const OAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1).meta({ description: 'Access Token' }),
  token_type: z.literal('Bearer').meta({ description: 'Token 类型，固定 Bearer' }),
  expires_in: z.int().nonnegative().meta({ description: 'Access Token 剩余有效秒数' }),
  refresh_token: z.string().min(1).meta({ description: '可轮换 Refresh Token' }),
  scope: z.string().min(1).meta({
    example: 'account:full',
    description: '空格分隔的已授予权限 Scope'
  }),
  session: SessionLifecycleSchema.optional().meta({
    description: 'FastGPT 会话生命周期扩展字段（标准 OAuth 客户端可忽略）'
  })
});
export type OAuthTokenResponse = z.infer<typeof OAuthTokenResponseSchema>;
