import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import {
  ApproveOAuthAuthorizeResponseSchema,
  ApproveOAuthDeviceBodySchema,
  CreateOAuthDeviceCodeBodySchema,
  CreateOAuthDeviceCodeResponseSchema,
  ExchangeOAuthTokenBodySchema,
  GetOAuthAuthorizeQuerySchema,
  GetOAuthAuthorizeResponseSchema,
  GetOAuthDeviceQuerySchema,
  GetOAuthDeviceResponseSchema,
  OAuthMetadataResponseSchema,
  OAuthTokenResponseSchema
} from './api';

export const OAuthPath: OpenAPIPath = {
  '/oauth/wellKnown': {
    get: {
      summary: 'RFC 8414 OAuth 2.0 授权服务器元数据发现',
      description:
        '通过 /.well-known/oauth-authorization-server 对外提供标准 RFC 8414 平铺 JSON 元数据。',
      tags: [DevApiTagsMap.userLogin],
      responses: {
        200: {
          description: '返回 RFC 8414 平铺 JSON 元数据',
          content: { 'application/json': { schema: OAuthMetadataResponseSchema } }
        }
      }
    }
  },
  '/oauth/device/code': {
    post: {
      summary: 'RFC 8628 发起 Device Code 设备授权',
      description:
        '接受 application/x-www-form-urlencoded 或 application/json，返回 RFC 8628 平铺 JSON 设备码与 8 位用户核对码。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/x-www-form-urlencoded': { schema: CreateOAuthDeviceCodeBodySchema },
          'application/json': { schema: CreateOAuthDeviceCodeBodySchema }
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
  '/oauth/token': {
    post: {
      summary: 'RFC 6749 / 8628 换票与刷新端点',
      description:
        '接受 application/x-www-form-urlencoded 或 application/json，支持 authorization_code / device_code / refresh_token，禁止浏览器 Cookie/Origin 调用且不下发 Set-Cookie，返回标准平铺 JSON。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/x-www-form-urlencoded': { schema: ExchangeOAuthTokenBodySchema },
          'application/json': { schema: ExchangeOAuthTokenBodySchema }
        }
      },
      responses: {
        200: {
          description: '返回 RFC 6749 §5.1 标准令牌响应（附带可选 session 生命周期扩展）',
          content: { 'application/json': { schema: OAuthTokenResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/session/oauth/authorize': {
    get: {
      summary: '浏览器授权页查询 Loopback PKCE 上下文',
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
  '/support/user/account/session/oauth/authorize/approve': {
    post: {
      summary: '浏览器主会话确认 OAuth 授权并签发一次性授权码',
      description:
        '处于 /session/* 控制面，单步校验浏览器同源 Access Cookie 与窄路径 HttpOnly Refresh Cookie 归属同一活跃非 OAuth 主会话后，签发 60 秒一次性授权码。',
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: GetOAuthAuthorizeQuerySchema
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
  '/support/user/account/session/oauth/device': {
    get: {
      summary: '浏览器授权页按用户码查询待确认设备信息',
      description: '校验 8 位 user_code 并返回待确认客户端与剩余有效期，绝不暴露 device_code。',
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
  '/support/user/account/session/oauth/device/approve': {
    post: {
      summary: '浏览器主会话确认设备码登录授权',
      description:
        '处于 /session/* 控制面，单步校验浏览器同源 Access Cookie 与窄路径 HttpOnly Refresh Cookie 归属同一活跃非 OAuth 主会话后，原子批准 pending 设备码。',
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
  }
};
