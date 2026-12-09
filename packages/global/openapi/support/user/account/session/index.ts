import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import {
  LogoutSessionBodySchema,
  RefreshSessionResponseSchema,
  SessionStatusResponseSchema
} from './api';

export const SessionPath: OpenAPIPath = {
  '/support/user/account/session/refresh': {
    post: {
      summary: '自动续约用户会话',
      description:
        '浏览器使用 HttpOnly Cookie（fastgpt_access_token / fastgpt_refresh_token）；原生客户端携带 x-fastgpt-session-transport: header 与 token / x-fastgpt-refresh-token 请求头（不下发 Set-Cookie）。Cookie 优先于 Header 且禁止跨通道混用。',
      tags: [DevApiTagsMap.userLogin],
      responses: {
        200: {
          description: '返回生命周期；浏览器凭证仅经 Cookie 更新，原生 Header 客户端返回完整凭证对',
          content: { 'application/json': { schema: RefreshSessionResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/session/status': {
    get: {
      summary: '查询登录生命周期',
      tags: [DevApiTagsMap.userLogin],
      responses: {
        200: {
          description: '返回当前登录会话的公开生命周期',
          content: { 'application/json': { schema: SessionStatusResponseSchema } }
        }
      }
    }
  },
  '/support/user/account/session/logout': {
    post: {
      summary: '退出当前或全部设备会话',
      description:
        "默认仅撤销当前设备会话（scope='current'），浏览器与 CLI 互不踢出；显式传入 scope='all' 时撤销当前账号全部设备会话。浏览器按通道清理会话 Cookie，原生 Header 客户端不下发 Set-Cookie。",
      tags: [DevApiTagsMap.userLogin],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: LogoutSessionBodySchema
          }
        }
      },
      responses: { 200: { description: '已按 scope 撤销会话并按传输通道清理会话 Cookie' } }
    }
  }
};
