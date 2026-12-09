import { z } from 'zod';
import {
  OAuthCodeChallengeMethodEnum,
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
  codeChallenge: z.string().min(43).max(128),
  codeChallengeMethod: OAuthCodeChallengeMethodEnum,
  createdAt: NonNegativeSafeIntegerSchema,
  expiresAt: NonNegativeSafeIntegerSchema
});
export type OAuthAuthCodeData = z.infer<typeof OAuthAuthCodeDataSchema>;

/** Device Code 授权态（RFC 8628）在 Redis 中的结构，键为 device_code 的 SHA-256 摘要。 */
export const OAuthDeviceGrantDataSchema = z.object({
  status: z.enum(['pending', 'approved']),
  clientId: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  scopes: z.array(OAuthScopeStringSchema).min(1).max(32),
  userCodeHash: DigestSchema,
  interval: z.int().positive(),
  lastPolledAt: NonNegativeSafeIntegerSchema,
  createdAt: NonNegativeSafeIntegerSchema,
  expiresAt: NonNegativeSafeIntegerSchema,
  clientIp: z.string().nullable().optional(),
  userId: z.string().min(1).optional(),
  teamId: z.string().min(1).optional(),
  tmbId: z.string().min(1).optional(),
  isRoot: z.boolean().optional(),
  approvedAt: NonNegativeSafeIntegerSchema.optional()
});
export type OAuthDeviceGrantData = z.infer<typeof OAuthDeviceGrantDataSchema>;

export const OAuthAuthCodeConsumeResultSchema = z.object({
  status: z.enum(['consumed', 'expired', 'invalid']),
  data: OAuthAuthCodeDataSchema.optional()
});
export type OAuthAuthCodeConsumeResult = z.infer<typeof OAuthAuthCodeConsumeResultSchema>;

export const OAuthDeviceApproveResultSchema = z.object({
  status: z.enum(['approved', 'expired', 'invalid', 'already_approved'])
});
export type OAuthDeviceApproveResult = z.infer<typeof OAuthDeviceApproveResultSchema>;

export const OAuthDevicePollResultSchema = z.object({
  status: z.enum(['approved', 'pending', 'slow_down', 'expired', 'invalid']),
  data: OAuthDeviceGrantDataSchema.optional(),
  interval: z.int().positive().optional()
});
export type OAuthDevicePollResult = z.infer<typeof OAuthDevicePollResultSchema>;
