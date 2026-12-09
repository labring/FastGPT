import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import {
  ApproveOAuthAuthorizeBodySchema,
  ApproveOAuthAuthorizeResponseSchema,
  ApproveOAuthDeviceBodySchema,
  CreateOAuthDeviceCodeBodySchema,
  CreateOAuthDeviceCodeResponseSchema,
  ExchangeOAuthTokenBodySchema,
  ExchangeOAuthTokenResponseSchema,
  GetOAuthAuthorizeQuerySchema,
  GetOAuthAuthorizeResponseSchema,
  GetOAuthDeviceQuerySchema,
  GetOAuthDeviceResponseSchema,
  OAuthMetadataResponseSchema
} from './api';

export const OAuthPath: OpenAPIPath = {
  '/support/user/account/oauth/metadata': {
    get: {
      summary: '获取 OAuth 2.0 发现元数据',
      description: '返回 FastGPT OAuth 授权与换票端点能力信息（兼容 RFC 8414）。',
      tags: [DevApiTagsMap.userLogin],
      responses: {
        200: {
          description: '返回 OAuth 服务端能力元数据',
          content: { 'application/json': { schema: OAuthMetadataResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/oauth/authorize': {
    get: {
      summary: '查询 OAuth 授权确认页上下文',
      description: '校验 Loopback PKCE 授权参数并返回客户端展示信息与当前账号，不自动签发授权码。',
      tags: [DevApiTagsMap.userLogin],
      requestParams: {
        query: GetOAuthAuthorizeQuerySchema
      },
      responses: {
        200: {
          description: '返回待确认客户端及当前账号信息',
          content: { 'application/json': { schema: GetOAuthAuthorizeResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/oauth/authorize/approve': {
    post: {
      summary: '确认 OAuth 授权并生成一次性授权码',
      description: '校验浏览器来源与登录态后签发 60 秒一次性授权码，返回回调跳转地址。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ApproveOAuthAuthorizeBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '返回携带 code 与 state 的回调地址',
          content: { 'application/json': { schema: ApproveOAuthAuthorizeResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/oauth/device/code': {
    post: {
      summary: '发起 OAuth Device Code 授权',
      description: '签发 10 分钟有效的 device_code 与 8 位用户核对码，供无浏览器或 SSH 终端登录。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: CreateOAuthDeviceCodeBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '返回 device_code、user_code、验证页地址与轮询间隔',
          content: { 'application/json': { schema: CreateOAuthDeviceCodeResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/oauth/device': {
    get: {
      summary: '按用户授权码查询待确认设备信息',
      description: '校验 8 位 user_code 并返回待确认客户端与剩余有效期。',
      tags: [DevApiTagsMap.userLogin],
      requestParams: {
        query: GetOAuthDeviceQuerySchema
      },
      responses: {
        200: {
          description: '返回待确认设备授权信息',
          content: { 'application/json': { schema: GetOAuthDeviceResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/oauth/device/approve': {
    post: {
      summary: '确认设备码登录授权',
      description: '原子批准 pending 设备码授权请求并绑定当前已登录账号。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ApproveOAuthDeviceBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '设备码授权已确认'
        }
      }
    }
  },
  '/support/user/account/oauth/token': {
    post: {
      summary: '使用 OAuth 授权码或设备码换取双令牌 Session',
      description:
        '仅限原生 Header 通道调用（需携带 x-fastgpt-session-transport: header 且不带 Cookie/Origin），返回独立设备的双令牌 SessionCredentials（不下发 Set-Cookie）。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ExchangeOAuthTokenBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '返回独立设备的双令牌会话凭证与授权 Scope',
          content: { 'application/json': { schema: ExchangeOAuthTokenResponseSchema } }
        }
      }
    }
  }
};
