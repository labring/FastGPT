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
      ttlSeconds: 60,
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
        ttlSeconds: 60,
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
    expect(tooFast).toEqual({ status: 'slow_down' });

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

  it('preserves expired status after natural TTL elapses (even after pending poll or approval) and physically evicts after retention grace', async () => {
    const shortRetentionCache = new OAuthGrantCache({
      redis: new RedisCacheAdapter({ getCommandClient: () => client }),
      deviceExpiredRetentionSeconds: 2
    });
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const now = Date.now();
    const pendingDeviceHash = sha256(`fgdc_exp_${randomBytes(16).toString('hex')}`);
    const pendingUserHash = sha256(`UC_EXP_${randomBytes(6).toString('hex')}`);
    const approvedDeviceHash = sha256(`fgdc_app_exp_${randomBytes(16).toString('hex')}`);
    const approvedUserHash = sha256(`UC_APP_${randomBytes(6).toString('hex')}`);

    expect(
      await shortRetentionCache.createDeviceGrant({
        deviceCodeHash: pendingDeviceHash,
        userCodeHash: pendingUserHash,
        ttlSeconds: 1,
        data: {
          status: 'pending',
          clientId: 'fastgpt-cli',
          source: 'cli',
          scopes: ['account:full'],
          userCodeHash: pendingUserHash,
          interval: 5,
          lastPolledAt: 0,
          createdAt: now,
          expiresAt: now + 1_000
        }
      })
    ).toBe(true);

    expect(
      await shortRetentionCache.createDeviceGrant({
        deviceCodeHash: approvedDeviceHash,
        userCodeHash: approvedUserHash,
        ttlSeconds: 1,
        data: {
          status: 'pending',
          clientId: 'fastgpt-cli',
          source: 'cli',
          scopes: ['account:full'],
          userCodeHash: approvedUserHash,
          interval: 5,
          lastPolledAt: 0,
          createdAt: now,
          expiresAt: now + 1_000
        }
      })
    ).toBe(true);

    // 1. 到期前先执行一次 pending 轮询与一次批准，验证两段 Lua SET PX 均不会把物理 TTL 截断回逻辑剩余有效期。
    expect(
      await shortRetentionCache.pollDeviceGrant({
        deviceCodeHash: pendingDeviceHash,
        clientId: 'fastgpt-cli',
        now: Date.now(),
        slowDownIncrementSeconds: 5,
        maxIntervalSeconds: 30
      })
    ).toEqual({ status: 'pending' });
    expect(
      await shortRetentionCache.approveDeviceGrantByUserCode({
        userCodeHash: approvedUserHash,
        now: Date.now(),
        approval: { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false }
      })
    ).toEqual({ status: 'approved' });

    // 2. 自然等待跨越 1 秒逻辑 TTL。
    await sleep(1_200);

    // 到期后浏览器批准必须被拒绝（不放宽授权截止时间），且不得删除主记录以免影响 CLI 收到 expired。
    expect(
      await shortRetentionCache.approveDeviceGrantByUserCode({
        userCodeHash: pendingUserHash,
        now: Date.now(),
        approval: { userId: 'u1', teamId: 't1', tmbId: 'm1', isRoot: false }
      })
    ).toEqual({ status: 'expired' });

    // 错误 clientId 仍返回 invalid，合法 clientId 在自然到期后返回 expired（而非 invalid）。
    expect(
      await shortRetentionCache.pollDeviceGrant({
        deviceCodeHash: pendingDeviceHash,
        clientId: 'other-client',
        now: Date.now(),
        slowDownIncrementSeconds: 5,
        maxIntervalSeconds: 30
      })
    ).toEqual({ status: 'invalid' });
    expect(
      await shortRetentionCache.pollDeviceGrant({
        deviceCodeHash: pendingDeviceHash,
        clientId: 'fastgpt-cli',
        now: Date.now(),
        slowDownIncrementSeconds: 5,
        maxIntervalSeconds: 30
      })
    ).toEqual({ status: 'expired' });

    // 曾批准但到期前未被换票的设备码，到期后绝不得再返回 approved，应返回 expired。
    expect(
      await shortRetentionCache.pollDeviceGrant({
        deviceCodeHash: approvedDeviceHash,
        clientId: 'fastgpt-cli',
        now: Date.now(),
        slowDownIncrementSeconds: 5,
        maxIntervalSeconds: 30
      })
    ).toEqual({ status: 'expired' });

    // 3. 自然等待跨越 2 秒物理保留窗口后，Redis 自动回收主记录，后续轮询返回 invalid。
    await sleep(2_200);
    expect(
      await shortRetentionCache.pollDeviceGrant({
        deviceCodeHash: pendingDeviceHash,
        clientId: 'fastgpt-cli',
        now: Date.now(),
        slowDownIncrementSeconds: 5,
        maxIntervalSeconds: 30
      })
    ).toEqual({ status: 'invalid' });
  });
});
