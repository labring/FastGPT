import { z } from 'zod';
import { fallbackEnum } from '../../../common/zod/enum';

export const SessionClientTypeEnum = fallbackEnum(
  ['browser', 'cli', 'api', 'unknown'] as const,
  'unknown'
);
export type SessionClientType = z.infer<typeof SessionClientTypeEnum>;

export const SessionDeviceKindEnum = fallbackEnum(
  ['desktop', 'mobile', 'tablet', 'cli', 'unknown'] as const,
  'unknown'
);
export type SessionDeviceKind = z.infer<typeof SessionDeviceKindEnum>;

/** 结构化的会话签发设备与客户端信息，供后续活跃设备列表展示。 */
export const SessionDeviceInfoSchema = z.object({
  clientType: SessionClientTypeEnum.meta({
    description: '签发来源类型：browser / cli / api / unknown'
  }),
  clientName: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .meta({ description: '浏览器或客户端名称，如 Chrome / Safari / FastGPT CLI' }),
  clientVersion: z.string().min(1).max(32).optional().meta({ description: '浏览器或客户端版本号' }),
  os: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .meta({ description: '操作系统，如 macOS / Windows / Linux / iOS / Android' }),
  arch: z
    .string()
    .min(1)
    .max(32)
    .optional()
    .meta({ description: 'CPU 架构（主要供 CLI 展示，如 arm64 / x64）' }),
  runtime: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .meta({ description: '运行环境（主要供 CLI 展示，如 node/v22.23.2 / bun/1.2）' }),
  deviceKind: SessionDeviceKindEnum.meta({
    description: '设备形态：desktop / mobile / tablet / cli / unknown'
  })
});
export type SessionDeviceInfo = z.infer<typeof SessionDeviceInfoSchema>;

/** 可公开的会话时间与上下文；不包含任何 Token 或摘要。 */
export const SessionLifecycleSchema = z.object({
  sessionId: z.string().min(1).meta({ description: '稳定的设备会话 ID，不能作为认证凭证' }),
  serverTime: z.int().nonnegative().meta({ description: '服务端响应时间，毫秒时间戳' }),
  createdAt: z.int().nonnegative().meta({ description: '首次登录时间，续约不会修改' }),
  accessExpiresAt: z.int().nonnegative().meta({ description: '当前 Access Token 到期时间' }),
  refreshExpiresAt: z.int().nonnegative().meta({ description: '当前可续约截止时间' }),
  absoluteExpiresAt: z.int().nonnegative().meta({ description: '本次登录最迟重新认证时间' }),
  generation: z.int().positive().meta({ description: '当前凭证代次' }),
  contextVersion: z.int().positive().meta({ description: '团队与安全上下文版本' })
});
export type SessionLifecycle = z.infer<typeof SessionLifecycleSchema>;

/** 服务端与原生客户端的凭证对合同；浏览器的 Refresh 只经 HttpOnly Cookie 传输。 */
export const SessionCredentialsSchema = z.object({
  token: z.string().min(1).meta({ description: '短期 Access Token' }),
  refreshToken: z.string().min(1).meta({ description: '仅供会话接口使用的 Refresh Token' }),
  session: SessionLifecycleSchema
});
export type SessionCredentials = z.infer<typeof SessionCredentialsSchema>;

/** 接口对外返回的会话凭证；浏览器仅经 HttpOnly Cookie 接收 Refresh，原生客户端返回完整凭证对。 */
export const IssuedSessionCredentialsSchema = SessionCredentialsSchema.partial({
  refreshToken: true
});
export type IssuedSessionCredentials = z.infer<typeof IssuedSessionCredentialsSchema>;
