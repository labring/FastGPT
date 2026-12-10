import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  OAuthCodeChallengeMethodEnum,
  OAuthCodeChallengeSchema,
  OAuthScopeStringSchema
} from '@fastgpt/global/support/user/oauth/type';
import { DigestSchema } from '../account/schema';
import { NonNegativeSafeIntegerSchema } from '../../runtime/schema';

/** 一次性授权码（Authorization Code + PKCE）在 Redis 中的结构，键为 code 的 SHA-256 摘要。 */
export const OAuthAuthCodeDataSchema = z.object({
  clientId: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  scopes: z.array(OAuthScopeStringSchema).min(1).max(32),
  userId: z.string().min(1),
  teamId: z.string().min(1),
  tmbId: z.string().min(1),
  isRoot: z.boolean(),
  redirectUri: z.string().min(1).max(2048),
  codeChallenge: OAuthCodeChallengeSchema,
  codeChallengeMethod: OAuthCodeChallengeMethodEnum,
  createdAt: NonNegativeSafeIntegerSchema,
  expiresAt: NonNegativeSafeIntegerSchema
});
export type OAuthAuthCodeData = z.infer<typeof OAuthAuthCodeDataSchema>;

/** Device Code 授权态（RFC 8628）在 Redis 中的结构，键为 device_code 的 SHA-256 摘要。 */
export const OAuthDeviceGrantDataSchema = z.object({
  status: strictEnum(['pending', 'approved'], {
    reason: 'OAuth 设备授权状态机强校验，未知状态禁止静默降级'
  }),
  clientId: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  scopes: z.array(OAuthScopeStringSchema).min(1).max(32),
  userCodeHash: DigestSchema,
  interval: z.int().positive(),
  lastPolledAt: NonNegativeSafeIntegerSchema,
  createdAt: NonNegativeSafeIntegerSchema,
  expiresAt: NonNegativeSafeIntegerSchema,
  userId: z.string().min(1).optional(),
  teamId: z.string().min(1).optional(),
  tmbId: z.string().min(1).optional(),
  isRoot: z.boolean().optional(),
  approvedAt: NonNegativeSafeIntegerSchema.optional()
});
export type OAuthDeviceGrantData = z.infer<typeof OAuthDeviceGrantDataSchema>;

export const OAuthAuthCodeConsumeResultSchema = z.object({
  status: strictEnum(['consumed', 'expired', 'invalid'], {
    reason: 'Redis Lua 授权码原子消费协议返回强校验，不可静默降级'
  }),
  data: OAuthAuthCodeDataSchema.optional()
});
export type OAuthAuthCodeConsumeResult = z.infer<typeof OAuthAuthCodeConsumeResultSchema>;

export const OAuthDeviceApproveResultSchema = z.object({
  status: strictEnum(['approved', 'expired', 'invalid', 'already_approved'], {
    reason: 'Redis Lua 设备码原子批准协议返回强校验，不可静默降级'
  })
});
export type OAuthDeviceApproveResult = z.infer<typeof OAuthDeviceApproveResultSchema>;

export const OAuthDevicePollResultSchema = z.object({
  status: strictEnum(['approved', 'pending', 'slow_down', 'expired', 'invalid'], {
    reason: 'Redis Lua 设备码原子轮询协议返回强校验，不可静默降级'
  }),
  data: OAuthDeviceGrantDataSchema.optional()
});
export type OAuthDevicePollResult = z.infer<typeof OAuthDevicePollResultSchema>;
