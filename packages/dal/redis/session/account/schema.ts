import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { SessionDeviceInfoSchema } from '@fastgpt/global/support/user/session/type';
import { OAuthSessionMetadataSchema } from '@fastgpt/global/support/user/oauth/type';
import { NonNegativeSafeIntegerSchema } from '../../runtime/schema';

export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** 账号会话业务数据的类型和写入校验合同。 */
export const SessionDataSchema = z.object({
  userId: z.string().min(1),
  teamId: z.string().min(1),
  tmbId: z.string().min(1),
  isRoot: z.boolean(),
  createdAt: NonNegativeSafeIntegerSchema,
  ip: z.string().nullable().optional(),
  device: SessionDeviceInfoSchema.optional(),
  oauth: OAuthSessionMetadataSchema.optional()
});
export type SessionData = z.infer<typeof SessionDataSchema>;

/** 单个设备的稳定账号会话；凭证仅保存摘要，原始登录时间不随刷新改变。 */
export const SessionTokenDataSchema = SessionDataSchema.extend({
  /** 本设备改密时写入事务中的密码更新时间。其他会话沿用登录时间。 */
  passwordVerifiedAt: NonNegativeSafeIntegerSchema.optional(),
  accessHash: DigestSchema,
  accessExpiresAt: z.int().nonnegative(),
  previousAccessHash: DigestSchema.optional(),
  previousAccessExpiresAt: z.int().nonnegative().optional(),
  refreshHash: DigestSchema,
  refreshExpiresAt: z.int().nonnegative(),
  absoluteExpiresAt: z.int().nonnegative(),
  generation: z.int().positive(),
  contextVersion: z.int().positive()
});
export type SessionTokenData = z.infer<typeof SessionTokenDataSchema>;

export const RotationResultSchema = z.object({
  status: strictEnum(
    ['rotated', 'replayed', 'fresh', 'invalid', 'revoked', 'expired', 'reuse', 'conflict'],
    {
      reason: 'Redis 会话轮换 Lua 返回状态为内部安全状态机契约，非法值必须 fail-closed 拒绝'
    }
  ),
  data: SessionTokenDataSchema.optional(),
  envelope: z.string().optional()
});
export type SessionTokenRotationResult = z.infer<typeof RotationResultSchema>;
