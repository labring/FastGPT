import type { VerificationCodeType } from '@fastgpt/global/support/user/account/verification/type';
import { redisCacheAdapter } from '../adapter';
import { createRedisLogicalKey } from '../runtime/keyspace';

type CooldownOwner = {
  type: VerificationCodeType;
  account: string;
  ownerToken: string;
};

const getKey = ({ type, account }: CooldownOwner) =>
  createRedisLogicalKey({
    namespace: 'verification:send-cooldown',
    version: 1,
    segments: [type, account]
  });

/** 成功投递后只等 TTL 到期，不续期。仅在发送失败时按本次令牌释放。 */
export const verificationSendCooldown = {
  async acquire(params: CooldownOwner & { ttlMs: number }) {
    return redisCacheAdapter.acquireLease({
      key: getKey(params),
      token: params.ownerToken,
      ttlMs: params.ttlMs,
      requireReady: true
    });
  },
  async release(params: CooldownOwner) {
    return redisCacheAdapter.releaseLease({ key: getKey(params), token: params.ownerToken });
  }
};
