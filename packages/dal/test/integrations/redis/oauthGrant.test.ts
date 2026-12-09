import Redis from 'ioredis';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { OAuthGrantCache } from '@fastgpt/dal/redis/session/oauth/oauthGrant';

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = redisUrl ? describe : describe.skip;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describeWithRedis('OAuthGrantCache real Redis Lua integration', () => {
  let client: Redis;
  let cache: OAuthGrantCache;

  beforeAll(async () => {
    client = new Redis(redisUrl!, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false
    });
    await client.connect();
    cache = new OAuthGrantCache({
      redis: new RedisCacheAdapter({ getCommandClient: () => client })
    });
  });

  afterAll(async () => {
    if (!client) return;
    await client.quit();
  });

  it('atomically consumes auth code only once under concurrent exchanges', async () => {
    const now = Date.now();
    const codeHash = sha256(`fgac_${randomBytes(16).toString('hex')}`);

    const created = await cache.createAuthCode({
      codeHash,
      ttlMs: 60_000,
      data: {
        clientId: 'fastgpt-cli',
        source: 'cli',
        scopes: ['account:full'],
        userId: 'user-1',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        isRoot: false,
        redirectUri: 'http://127.0.0.1:54321/callback',
        codeChallenge: 'a'.repeat(43),
        codeChallengeMethod: 'S256',
        createdAt: now,
        expiresAt: now + 60_000
      }
    });
    expect(created).toBe(true);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => cache.consumeAuthCode({ codeHash, now: now + 100 }))
    );
    expect(results.filter((r) => r.status === 'consumed')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'invalid')).toHaveLength(7);
  });

  it('executes full Device Code create, lookup, slow_down, atomic approve, and single-use poll on real Redis', async () => {
    const now = Date.now();
    const deviceCodeHash = sha256(`fgdc_${randomBytes(16).toString('hex')}`);
    const userCodeHash = sha256(`UC${randomBytes(6).toString('hex')}`);

    expect(
      await cache.createDeviceGrant({
        deviceCodeHash,
        userCodeHash,
        ttlMs: 60_000,
        data: {
          status: 'pending',
          clientId: 'fastgpt-cli',
          source: 'cli',
          scopes: ['account:full'],
          userCodeHash,
          interval: 5,
          lastPolledAt: 0,
          createdAt: now,
          expiresAt: now + 60_000
        }
      })
    ).toBe(true);

    const lookedUp = await cache.getDeviceGrantByUserCode(userCodeHash);
    expect(lookedUp?.deviceCodeHash).toBe(deviceCodeHash);
    expect(lookedUp?.data.status).toBe('pending');

    const firstPoll = await cache.pollDeviceGrant({
      deviceCodeHash,
      clientId: 'fastgpt-cli',
      now: now + 100,
      slowDownIncrementSeconds: 5,
      maxIntervalSeconds: 30
    });
    expect(firstPoll.status).toBe('pending');

    const tooFast = await cache.pollDeviceGrant({
      deviceCodeHash,
      clientId: 'fastgpt-cli',
      now: now + 1_000,
      slowDownIncrementSeconds: 5,
      maxIntervalSeconds: 30
    });
    expect(tooFast).toEqual({ status: 'slow_down', interval: 10 });

    const approved = await cache.approveDeviceGrantByUserCode({
      userCodeHash,
      now: now + 2_000,
      approval: { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false }
    });
    expect(approved.status).toBe('approved');

    // Concurrent polls after approval: exactly 1 succeeds and consumes the grant
    const pollResults = await Promise.all(
      Array.from({ length: 6 }, () =>
        cache.pollDeviceGrant({
          deviceCodeHash,
          clientId: 'fastgpt-cli',
          now: now + 15_000,
          slowDownIncrementSeconds: 5,
          maxIntervalSeconds: 30
        })
      )
    );
    expect(pollResults.filter((r) => r.status === 'approved')).toHaveLength(1);
    expect(pollResults.filter((r) => r.status === 'invalid')).toHaveLength(5);
  });
});
