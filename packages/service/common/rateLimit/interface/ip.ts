import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { defineRateLimitInterface } from '../core';
import { RateLimitSceneEnum } from '../type';

/** 策略名也是 Redis 键的一部分。计数和 HTTP 超限提示共用同一份额度与窗口。 */
export const ipRateLimitConfig = {
  'wechat-login-qrcode': { limit: 10, seconds: 60 },
  'puzzle-create': { limit: 30, seconds: 60 },
  'puzzle-verify': { limit: 60, seconds: 60 },
  'session-refresh': { limit: 120, seconds: 60 },
  'oauth-device-code': { limit: 30, seconds: 60 },
  'oauth-authorize-query': { limit: 60, seconds: 60 },
  'oauth-authorize-approve': { limit: 60, seconds: 60 },
  'oauth-device-query': { limit: 60, seconds: 60 },
  'oauth-device-approve': { limit: 60, seconds: 60 },
  'oauth-token': { limit: 120, seconds: 60 }
} as const;

export type IpRateLimitPolicy = keyof typeof ipRateLimitConfig;

const ipRateLimit = defineRateLimitInterface<{ policy: IpRateLimitPolicy; ip: string }>({
  scene: RateLimitSceneEnum.Ip,
  policy: ({ policy }) => policy,
  failureMode: 'open',
  getKeySegments: ({ ip }) => ['ip', ip],
  getLimit: ({ policy }) => ipRateLimitConfig[policy].limit,
  getWindowSeconds: ({ policy }) => ipRateLimitConfig[policy].seconds,
  createError: () => ERROR_ENUM.tooManyRequest
});

/** 原子增加指定 IP 的接口计数，并返回是否仍在额度内。 */
export const checkIPRateLimit = ipRateLimit.check;
