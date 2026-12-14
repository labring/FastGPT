import { z } from 'zod';
import { strictEnum } from '../../../../../common/zod/enum';
import { SessionLifecycleSchema } from '../../../../../support/user/session/type';

/* ============================================================================
 * API: 刷新用户会话
 * Route: POST /api/support/user/account/session/refresh
 * Method: POST
 * Description: 浏览器以 HttpOnly Cookie 刷新；原生 Header 客户端通过 token 与 x-fastgpt-refresh-token 请求头刷新，且与 Cookie 通道严格隔离。不会创建新设备会话。
 * Tags: ['用户登录']
 * ============================================================================ */
const RefreshSessionStatusSchema = strictEnum(['fresh', 'rotated', 'replayed'], {
  reason: '会话刷新状态协议强校验，拒绝未知刷新结果避免 CLI 误覆写本地凭据'
});

export const RefreshSessionResponseSchema = z.object({
  status: RefreshSessionStatusSchema.meta({
    description: '无需续约、已轮换或复用了同一轮换结果'
  }),
  session: SessionLifecycleSchema,
  token: z
    .string()
    .optional()
    .meta({ description: '原生 Header 客户端轮换后的 Access，浏览器使用 Cookie' }),
  refreshToken: z.string().optional().meta({ description: '仅原生 Header 客户端返回的 Refresh' })
});
export type RefreshSessionResponse = z.infer<typeof RefreshSessionResponseSchema>;

/* ============================================================================
 * API: 查询当前登录会话生命周期
 * Route: GET /api/support/user/account/session/status
 * Method: GET
 * Description: 返回预刷新所需的公开会话生命周期时间。
 * Tags: ['用户登录']
 * ============================================================================ */
export const SessionStatusResponseSchema = z.object({ session: SessionLifecycleSchema });
export type SessionStatusResponse = z.infer<typeof SessionStatusResponseSchema>;

/* ============================================================================
 * API: 退出登录会话
 * Route: POST /api/support/user/account/session/logout
 * Method: POST
 * Description: 默认仅退出当前设备会话（scope='current'），避免 CLI 与浏览器互踢；传 scope='all' 可撤销当前账号全部设备会话。
 * Tags: ['用户登录']
 * ============================================================================ */
const LogoutSessionScopeEnum = strictEnum(['current', 'all'], {
  reason: '登出范围写路径入参强校验，避免非法值误触发全设备下线'
});
export type LogoutSessionScope = z.infer<typeof LogoutSessionScopeEnum>;

export const LogoutSessionBodySchema = z.object({
  scope: LogoutSessionScopeEnum.optional().meta({
    example: 'current',
    description: "退出范围：'current' 仅退出当前设备会话（默认），'all' 退出当前账号全部设备会话"
  })
});
