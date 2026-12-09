import { z } from 'zod';
import {
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '../../../../../support/user/oauth/constants';
import {
  OAuthCodeChallengeMethodEnum,
  OAuthGrantTypeEnum,
  OAuthPublicClientInfoSchema,
  OAuthScopeStringSchema,
  OAuthUserSummarySchema
} from '../../../../../support/user/oauth/type';
import { SessionCredentialsSchema } from '../../../../../support/user/session/type';

/* ============================================================================
 * API: 获取 FastGPT OAuth 2.0 服务端能力元数据
 * Route: GET /api/support/user/account/oauth/metadata
 * Method: GET
 * Description: 返回 OAuth 2.0 发现元数据（兼容 RFC 8414），供 CLI 及后续生态客户端探测授权与换票端点。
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
  device_verification_uri: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/oauth/device',
    description: '浏览器设备码授权页地址'
  }),
  device_authorization_endpoint: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/api/support/user/account/oauth/device/code',
    description: 'Device Code 发起端点'
  }),
  token_endpoint: z.string().url().meta({
    example: 'https://cloud.fastgpt.cn/api/support/user/account/oauth/token',
    description: '授权码/设备码换票端点'
  }),
  grant_types_supported: z.array(OAuthGrantTypeEnum).meta({
    description: '支持的 OAuth Grant 类型列表'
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
 * API: 查询 OAuth 授权确认页上下文
 * Route: GET /api/support/user/account/oauth/authorize
 * Method: GET
 * Description: 校验 Loopback PKCE 授权参数，返回客户端展示信息与当前已登录账号摘要，绝不自动签发授权码。
 * Tags: ['用户账号']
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
  response_type: z.literal('code').meta({
    example: 'code',
    description: '响应类型，仅支持 code'
  }),
  state: z.string().trim().min(8).max(256).meta({
    description: '客户端生成的防 CSRF 随机 state'
  }),
  code_challenge: z.string().trim().min(43).max(128).meta({
    description: 'PKCE S256 code_challenge（base64url）'
  }),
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

/* ============================================================================
 * API: 用户确认 OAuth Loopback 授权
 * Route: POST /api/support/user/account/oauth/authorize/approve
 * Method: POST
 * Description: 在浏览器用户显式点击同意授权后签发 60 秒一次性授权码，返回安全拼接的回调跳转地址。
 * Tags: ['用户账号']
 * ============================================================================ */
export const ApproveOAuthAuthorizeBodySchema = GetOAuthAuthorizeQuerySchema;
export type ApproveOAuthAuthorizeBody = z.infer<typeof ApproveOAuthAuthorizeBodySchema>;

export const ApproveOAuthAuthorizeResponseSchema = z.object({
  redirectTo: z.string().url().meta({
    example: 'http://127.0.0.1:54321/callback?code=fgac_xxx&state=xxx',
    description: '携带一次性授权码和 state 的回调地址'
  })
});
export type ApproveOAuthAuthorizeResponse = z.infer<typeof ApproveOAuthAuthorizeResponseSchema>;

/* ============================================================================
 * API: 发起 OAuth Device Code 授权（RFC 8628）
 * Route: POST /api/support/user/account/oauth/device/code
 * Method: POST
 * Description: 为 SSH、容器或无浏览器终端签发 device_code 与 8 位用户核对码。
 * Tags: ['用户账号']
 * ============================================================================ */
export const CreateOAuthDeviceCodeBodySchema = z.object({
  client_id: z.string().trim().min(1).max(64).meta({
    example: 'fastgpt-cli',
    description: 'OAuth 客户端 ID'
  }),
  scope: z.string().trim().max(256).optional().meta({
    example: 'account:full',
    description: '可选授权 Scope'
  }),
  source: z.string().trim().min(1).max(64).optional().meta({
    example: 'cli',
    description: '可选客户端来源标记，预留生态细分统计'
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
 * API: 查询待确认设备授权信息
 * Route: GET /api/support/user/account/oauth/device
 * Method: GET
 * Description: 按 8 位 user_code 查询待确认设备授权的客户端信息与剩余有效期，绝不暴露 device_code。
 * Tags: ['用户账号']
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

/* ============================================================================
 * API: 浏览器用户确认设备码授权
 * Route: POST /api/support/user/account/oauth/device/approve
 * Method: POST
 * Description: 原子将 pending 设备授权标记为 approved 并绑定当前已登录账号。
 * Tags: ['用户账号']
 * ============================================================================ */
export const ApproveOAuthDeviceBodySchema = z.object({
  user_code: z.string().trim().min(1).max(32).meta({
    example: 'K7M2-P9QX',
    description: '终端显示的 8 位授权码'
  })
});
export type ApproveOAuthDeviceBody = z.infer<typeof ApproveOAuthDeviceBodySchema>;

/* ============================================================================
 * API: 使用 OAuth 授权码或设备码换取双令牌 Session 凭证
 * Route: POST /api/support/user/account/oauth/token
 * Method: POST
 * Description: 仅允许原生 Header 通道调用（禁止 Cookie/Origin），校验 PKCE 或 Device Code 后签发独立设备双令牌 Session。
 * Tags: ['用户账号']
 * ============================================================================ */
export const ExchangeOAuthAuthorizationCodeBodySchema = z.object({
  grant_type: z.literal(OAUTH_GRANT_TYPE_AUTHORIZATION_CODE),
  client_id: z.string().trim().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  code: z.string().trim().min(1).max(256).meta({ description: '一次性授权码' }),
  redirect_uri: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .meta({ description: '与授权阶段一致的回调地址' }),
  code_verifier: z
    .string()
    .trim()
    .min(43)
    .max(128)
    .meta({ description: 'PKCE code_verifier 明文' }),
  source: z.string().trim().min(1).max(64).optional().meta({ description: '可选客户端来源标记' })
});

export const ExchangeOAuthDeviceCodeBodySchema = z.object({
  grant_type: z.literal(OAUTH_GRANT_TYPE_DEVICE_CODE),
  client_id: z.string().trim().min(1).max(64).meta({ description: 'OAuth 客户端 ID' }),
  device_code: z.string().trim().min(1).max(256).meta({ description: '设备码' }),
  source: z.string().trim().min(1).max(64).optional().meta({ description: '可选客户端来源标记' })
});

export const ExchangeOAuthTokenBodySchema = z.discriminatedUnion('grant_type', [
  ExchangeOAuthAuthorizationCodeBodySchema,
  ExchangeOAuthDeviceCodeBodySchema
]);
export type ExchangeOAuthTokenBody = z.infer<typeof ExchangeOAuthTokenBodySchema>;

export const ExchangeOAuthTokenResponseSchema = SessionCredentialsSchema.extend({
  scope: z.string().min(1).meta({
    example: 'account:full',
    description: '空格分隔的已授予权限 Scope'
  }),
  clientId: z.string().min(1).meta({
    example: 'fastgpt-cli',
    description: '归属 OAuth 客户端 ID'
  })
});
export type ExchangeOAuthTokenResponse = z.infer<typeof ExchangeOAuthTokenResponseSchema>;
