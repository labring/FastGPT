import { randomUUID } from 'node:crypto';
import { VerificationCodeTypeEnum } from '@fastgpt/global/support/user/account/verification/constants';
import { closeRedisRuntime, configureRedisRuntime } from '@fastgpt/dal/redis/runtime/connection';
import { verificationSendCooldown } from '@fastgpt/dal/redis/caches/verificationSendCooldown';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const redisUrl = process.env.REDIS_INTEGRATION_URL;

describe.runIf(redisUrl)('verification send cooldown on Redis', () => {
  beforeAll(() => {
    if (!redisUrl) throw new Error('Missing Redis integration URL');
    configureRedisRuntime({ redisUrl });
  });
  afterAll(async () => {
    await closeRedisRuntime();
  });

  it('admits a single owner per recipient and template and only releases that owner', async () => {
    const account = `test:+{*}:${randomUUID()}@example.com`;
    const attempts = Array.from({ length: 32 }, () => ({
      type: VerificationCodeTypeEnum.login as const,
      account,
      ownerToken: randomUUID(),
      ttlMs: 60_000
    }));
    const acquired = await Promise.all(attempts.map(verificationSendCooldown.acquire));
    expect(acquired.filter(Boolean)).toHaveLength(1);
    const owner = attempts[acquired.indexOf(true)];
    const other = attempts[acquired.indexOf(false)];
    const anotherType = { ...other, type: VerificationCodeTypeEnum.bindNotification } as const;
    const anotherAccount = { ...other, account: `other-${account}` };

    expect(await verificationSendCooldown.acquire(anotherType)).toBe(true);
    expect(await verificationSendCooldown.acquire(anotherAccount)).toBe(true);
    expect(await verificationSendCooldown.release(other)).toBe(false);
    expect(await verificationSendCooldown.acquire(other)).toBe(false);
    expect(await verificationSendCooldown.release(owner)).toBe(true);
    expect(await verificationSendCooldown.acquire(other)).toBe(true);
    for (const current of [other, anotherType, anotherAccount]) {
      expect(await verificationSendCooldown.release(current)).toBe(true);
    }
  });

  it('expires without renewal and rejects a stale release after takeover', async () => {
    const old = {
      type: VerificationCodeTypeEnum.login as const,
      account: `${randomUUID()}@example.com`,
      ownerToken: randomUUID(),
      ttlMs: 150
    };
    const next = { ...old, ownerToken: randomUUID(), ttlMs: 60_000 };
    expect(await verificationSendCooldown.acquire(old)).toBe(true);
    await vi.waitFor(
      async () => {
        expect(await verificationSendCooldown.acquire(next)).toBe(true);
      },
      { timeout: 3000 }
    );
    expect(await verificationSendCooldown.release(old)).toBe(false);
    expect(await verificationSendCooldown.acquire(old)).toBe(false);
    expect(await verificationSendCooldown.release(next)).toBe(true);
  });
});
