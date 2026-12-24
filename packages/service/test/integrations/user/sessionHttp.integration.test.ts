import { createServer, type Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  createUserSession,
  delUserAllSession,
  sessionTokenCache,
  getUserSessionCount,
  authUserSession,
  rekeyUserSession,
  getTeamSwitchSession,
  userSessionTokenService
} from '@fastgpt/service/support/user/session';
import {
  SESSION_ACCESS_COOKIE_NAME,
  SESSION_REFRESH_COOKIE_NAME
} from '@fastgpt/global/support/user/session/constants';
import { serviceEnv } from '@fastgpt/service/env';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import {
  refreshSessionHandler,
  sessionStatusHandler,
  logoutSessionHandler
} from '@fastgpt/service/support/user/session/controller';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import { apiI18n } from '@/service/middleware/i18n';
import { closeRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import { oauthService } from '@fastgpt/service/support/user/oauth';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CODE_CHALLENGE_METHOD_S256
} from '@fastgpt/global/support/user/oauth/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { responseWrite, sseErrRes } from '@fastgpt/service/common/response';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { NodeApiRequest, NodeApiResponse } from '@fastgpt/service/types/http';
import type { SessionCredentials } from '@fastgpt/global/support/user/session/type';
import {
  createPasswordChangeSession,
  updatePassword
} from '@fastgpt/service/support/user/account/password/service';
import { rekeyAfterPasswordChange } from '@fastgpt/service/support/user/session/service';
import { withUserLock } from '@fastgpt/service/support/user/lock';
import { UserSessionTokenService } from '@fastgpt/service/support/user/session/tokenService';
import { SessionTokenCache } from '@fastgpt/dal/redis/session/account/sessionToken';
import {
  asRedisLogicalKey,
  RedisCacheAdapter,
  redisCacheAdapter
} from '@fastgpt/dal/redis/adapter';

describe('Session HTTP pipeline with real Mongo and Redis', () => {
  const runId = randomUUID();
  let server: Server;
  let baseUrl: string;
  let userId: string;
  let teamId: string;
  let tmbId: string;

  const cookie = (pair: SessionCredentials, includeAccess = true) =>
    `${includeAccess ? `${SESSION_ACCESS_COOKIE_NAME}=${pair.token}; ` : ''}${SESSION_REFRESH_COOKIE_NAME}=${pair.refreshToken}`;

  const request = async (path: string, options: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE,
        'content-type': 'application/json',
        origin: baseUrl,
        ...options.headers
      }
    });
    return { response, body: await response.json() };
  };

  beforeAll(async () => {
    const uri = process.env.SESSION_TEST_MONGODB_URI!;
    const databaseName = new URL(uri).pathname.slice(1);
    if (!databaseName.startsWith('fastgpt_session_test_'))
      throw new Error('Refusing a non-session-test Mongo database');
    configureDalRuntime({ dialect: 'mongo', mainWriteUrl: uri });
    await connectionMongo.connect(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 });
    global.systemInstanceConfig = resolveSystemInstanceConfig();
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: `session-${runId}`,
        status: UserStatusEnum.active
      }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: `session-${runId}`, ownerId: user._id }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        userId: String(user._id),
        teamId: String(team._id),
        name: 'Session tester',
        nameSortKey: buildTeamMemberNameSortKey('Session tester'),
        status: TeamMemberStatusEnum.active
      }
    });
    userId = String(user._id);
    teamId = String(team._id);
    tmbId = String(member._id);
    const handlers = {
      '/refresh': createApiEntry({ requestI18n: apiI18n })(refreshSessionHandler),
      '/status': createApiEntry({ requestI18n: apiI18n })(sessionStatusHandler),
      '/logout': createApiEntry({ requestI18n: apiI18n })(logoutSessionHandler),
      '/business': createApiEntry({ requestI18n: apiI18n })(async (req) => {
        const cert = await authCert({ req, authToken: true });
        return { userId: cert.userId, sessionId: cert.sessionId, teamId: cert.teamId };
      }),
      '/sse-business': createApiEntry({ requestI18n: apiI18n })(async (req, res) => {
        try {
          const cert = await authCert({ req, authToken: true });
          res.setHeader('Content-Type', 'text/event-stream;charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          responseWrite({
            res,
            event: SseResponseEventEnum.answer,
            data: JSON.stringify({ userId: cert.userId, sessionId: cert.sessionId })
          });
        } catch (err) {
          sseErrRes(res, err);
        } finally {
          res.end();
        }
      }),
      '/root-business': createApiEntry({ requestI18n: apiI18n })(async (req) => ({
        isRoot: (await authCert({ req, authRoot: true })).isRoot
      })),
      '/key-business': createApiEntry({ requestI18n: apiI18n })(async (req) => ({
        userId: (await authCert({ req, authApiKey: true })).userId
      })),
      '/unavailable': createApiEntry({ requestI18n: apiI18n })(async (req) => {
        const client = new Redis(process.env.REDIS_INTEGRATION_URL!, {
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          lazyConnect: true
        });
        try {
          await client.connect();
          await client.ping();
          client.disconnect();
          const service = new UserSessionTokenService({
            secret: 'isolated-cache-failure',
            cache: new SessionTokenCache({
              redis: new RedisCacheAdapter({ getCommandClient: () => client })
            })
          });
          await service.auth(String(req.headers.token));
          return { executed: true };
        } finally {
          client.disconnect();
        }
      })
    };
    server = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const req = incoming as NodeApiRequest;
      req.body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      req.query = {};
      const res = outgoing as NodeApiResponse;
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (data) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
      };
      const handler = handlers[req.url as keyof typeof handlers];
      if (!handler) {
        res.status(404).json({ code: 404 });
        return;
      }
      await handler(req, res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (userId) await delUserAllSession(userId);
    if (connectionMongo.connection.readyState === 1) {
      await injectRepo(TeamMemberRepoToken).deleteByTeam({ teamId });
      await injectRepo(TeamRepoToken).deleteById({ id: teamId });
      await connectionMongo.connection
        .collection('users')
        .deleteMany({ _id: new Types.ObjectId(userId) });
      await injectRepo(OpenApiRepoToken).deleteByTeam({ teamId });
      await closeDbRuntime();
      await connectionMongo.disconnect();
    }
    await closeRedisRuntime();
  });

  beforeEach(async () => {
    await delUserAllSession(userId);
    await injectRepo(UserRepoToken).updateStatusByIds({
      ids: [userId],
      status: UserStatusEnum.active
    });
  });

  it('recovers without Access, writes two fixed HttpOnly cookies, and revokes via Refresh-only logout', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const status = await request('/status', { headers: { cookie: cookie(pair) } });
    expect(status.response.status).toBe(200);
    expect(status.body.data.session.sessionId).toBe(pair.session.sessionId);
    const missing = await request('/business');
    expect(missing.response.status).toBe(401);
    expect(missing.body.statusText).toBe(SessionErrEnum.accessMissing);
    expect(missing.response.headers.getSetCookie()).toEqual([]);

    // 排除 createUserSession 的首次触发，单独验证 /refresh 成功续期也会触发当前用户的保活去重
    const { redisCacheAdapter } = await import('@fastgpt/dal/redis/adapter');
    const instanceConfig = global.systemInstanceConfig;
    if (!instanceConfig) {
      throw new Error('Expected global.systemInstanceConfig to be initialized');
    }
    const prevSubPlans = instanceConfig.commercial.subPlans;
    instanceConfig.commercial.subPlans = {
      standard: {
        free: {
          price: 0,
          totalPoints: 100,
          maxTeamMember: 1,
          maxAppAmount: 5,
          maxDatasetAmount: 1,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };
    const keepAliveSpy = vi.spyOn(redisCacheAdapter, 'setIfAbsent').mockResolvedValue(false);
    let renewed: Awaited<ReturnType<typeof request>>;
    try {
      renewed = await request('/refresh', {
        method: 'POST',
        body: '{}',
        headers: { cookie: cookie(pair, false) }
      });
      expect(renewed.response.status).toBe(200);
      await vi.waitFor(() => {
        expect(keepAliveSpy).toHaveBeenCalledWith({
          key: `cache:teamKeepAlive:user:${userId.toLowerCase()}`,
          value: '1',
          ttlSeconds: 86400
        });
      });
    } finally {
      keepAliveSpy.mockRestore();
      instanceConfig.commercial.subPlans = prevSubPlans;
    }
    expect(renewed.body.data.status).toBe('rotated');
    expect(renewed.body.data).not.toHaveProperty('token');
    expect(renewed.body.data).not.toHaveProperty('refreshToken');
    const cookies = renewed.response.headers.getSetCookie();
    expect(cookies.length).toBe(2);
    expect(cookies[0].startsWith(`${SESSION_ACCESS_COOKIE_NAME}=at.`)).toBe(true);
    expect(cookies[0].includes('HttpOnly')).toBe(true);
    expect(cookies[1].startsWith(`${SESSION_REFRESH_COOKIE_NAME}=rt.`)).toBe(true);
    expect(cookies[1].includes('Path=/api/support/user/account/session')).toBe(true);
    expect(cookies[1].includes('HttpOnly')).toBe(true);
    expect(renewed.response.headers.get('cache-control')).toBe('no-store');
    const refreshCookie = cookies[1].split(';')[0];
    const logout = await request('/logout', {
      method: 'POST',
      body: '{}',
      headers: { cookie: refreshCookie }
    });
    expect(logout.response.status).toBe(200);
    expect(logout.response.headers.getSetCookie()).toHaveLength(2);
    expect(logout.response.headers.getSetCookie().every((c) => c.includes('Max-Age=0'))).toBe(true);
    await expect(sessionTokenCache.get(pair.session.sessionId)).resolves.toBeUndefined();
    const retry = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: { cookie: refreshCookie }
    });
    expect(retry.response.status).toBe(401);
    expect(retry.body.statusText).toBe(SessionErrEnum.revoked);
    expect(retry.response.headers.getSetCookie()).toEqual([]);
  });

  it('enforces browser origin and RT transport while native clients receive the complete rotated pair', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const forged = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: { origin: 'https://other.example', cookie: cookie(pair) }
    });
    expect(forged.response.status).toBe(403);
    expect(forged.body.statusText).toBe(SessionErrEnum.csrfInvalid);
    // 浏览器 Cookie 通道下禁止借助 Header 携带 Refresh，也不再接受 Body 中的 Refresh。
    const crossHeaderRefresh = await request('/refresh', {
      method: 'POST',
      headers: {
        cookie: `${SESSION_ACCESS_COOKIE_NAME}=${pair.token}`,
        'x-fastgpt-refresh-token': pair.refreshToken
      }
    });
    expect(crossHeaderRefresh.body.statusText).toBe(SessionErrEnum.refreshInvalid);
    const bodyRefreshRejected = await request('/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: pair.refreshToken }),
      headers: { cookie: `${SESSION_ACCESS_COOKIE_NAME}=${pair.token}` }
    });
    expect(bodyRefreshRejected.body.statusText).toBe(SessionErrEnum.refreshInvalid);

    // 未声明原生 Header 传输（或带有 Origin / Cookie）时，禁止使用 Header 通道刷新。
    const headerWithoutTransport = await request('/refresh', {
      method: 'POST',
      headers: { 'x-fastgpt-refresh-token': pair.refreshToken }
    });
    expect(headerWithoutTransport.body.statusText).toBe(SessionErrEnum.refreshInvalid);
    const headerWithOrigin = await request('/refresh', {
      method: 'POST',
      headers: {
        origin: new URL(baseUrl).origin,
        'x-fastgpt-session-transport': 'header',
        'x-fastgpt-refresh-token': pair.refreshToken
      }
    });
    expect(headerWithOrigin.body.statusText).toBe(SessionErrEnum.refreshInvalid);

    // Cookie 仅有 Refresh + Header 有 Access：业务鉴权与刷新均严格锁死在 Cookie 通道，不交叉借用 Header Access。
    const crossBusiness = await request('/business', {
      headers: {
        cookie: `${SESSION_REFRESH_COOKIE_NAME}=${pair.refreshToken}`,
        token: pair.token
      }
    });
    expect(crossBusiness.response.status).toBe(401);
    expect(crossBusiness.body.statusText).toBe(SessionErrEnum.accessMissing);

    const wrongMethod = await request('/refresh', { headers: { cookie: cookie(pair) } });
    expect(wrongMethod.response.status).toBe(405);
    expect(wrongMethod.response.headers.get('allow')).toBe('POST');

    // 原生 Header 通道：全量凭据走请求头，响应返回完整凭证对且不下发 Set-Cookie。
    const native = await fetch(`${baseUrl}/refresh`, {
      method: 'POST',
      headers: {
        'x-fastgpt-session-transport': 'header',
        'x-fastgpt-refresh-token': pair.refreshToken
      }
    });
    expect(native.status).toBe(200);
    expect(native.headers.getSetCookie()).toEqual([]);
    const result = (await native.json()).data;
    expect(/^at\./.test(result.token)).toBe(true);
    expect(/^rt\./.test(result.refreshToken)).toBe(true);
    expect(result.session.sessionId).toBe(pair.session.sessionId);
    expect(await getUserSessionCount(userId)).toBe(1);
    const fresh = await fetch(`${baseUrl}/refresh`, {
      method: 'POST',
      headers: {
        'x-fastgpt-session-transport': 'header',
        token: result.token,
        'x-fastgpt-refresh-token': result.refreshToken
      }
    });
    const freshData = (await fresh.json()).data;
    expect(freshData.status).toBe('fresh');
    expect(freshData.session.generation).toBe(result.session.generation);
    expect(freshData.session.refreshExpiresAt).toBe(result.session.refreshExpiresAt);
    expect(fresh.headers.getSetCookie()).toEqual([]);
  });

  it('refuses renewal after the real account is disabled and invalidates its existing Access', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    await injectRepo(UserRepoToken).updateStatusByIds({
      ids: [userId],
      status: UserStatusEnum.forbidden
    });
    const renewed = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: { cookie: cookie(pair) }
    });
    expect(renewed.response.status).toBe(401);
    expect(renewed.body.statusText).toBe(SessionErrEnum.revoked);
    await expect(authUserSession(pair.token)).rejects.toThrow(SessionErrEnum.revoked);
  });

  it('returns one successor pair to concurrent HTTP refreshes via the 60s idempotency window', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const results = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const response = await fetch(`${baseUrl}/refresh`, {
          method: 'POST',
          headers: {
            'x-fastgpt-session-transport': 'header',
            'x-fastgpt-refresh-token': pair.refreshToken
          }
        });
        return { status: response.status, data: (await response.json()).data };
      })
    );
    expect(results.map((result) => result.status)).toEqual(Array(12).fill(200));
    expect(new Set(results.map((result) => result.data.token)).size).toBe(1);
    expect(new Set(results.map((result) => result.data.refreshToken)).size).toBe(1);
    expect(results.every((result) => result.data.session.generation === 2)).toBe(true);
    expect(await getUserSessionCount(userId)).toBe(1);
  });

  it('keeps password authorization across ordinary refresh and rekeys only the surviving device after a real password transaction', async () => {
    const original = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const other = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const authorization = await createPasswordChangeSession({
      userId,
      loginSessionId: original.session.sessionId
    });
    const response = await fetch(`${baseUrl}/refresh`, {
      method: 'POST',
      headers: {
        'x-fastgpt-session-transport': 'header',
        'x-fastgpt-refresh-token': original.refreshToken
      }
    });
    expect(response.status).toBe(200);
    const refreshed = (await response.json()).data;
    const next = await withUserLock(userId, async () => {
      const passwordUpdateTime = await updatePassword({
        sessionId: authorization.sessionId,
        userId,
        loginSessionId: refreshed.session.sessionId,
        newPassword: `password-${runId}`
      });
      return rekeyAfterPasswordChange({
        userId,
        sessionId: refreshed.session.sessionId,
        passwordUpdateTime
      });
    });
    expect(next.session.sessionId).toBe(original.session.sessionId);
    expect(next.session.createdAt).toBe(original.session.createdAt);
    expect(next.session.absoluteExpiresAt).toBe(original.session.absoluteExpiresAt);
    expect(next.session.contextVersion).toBe(2);
    await expect(authUserSession(other.token)).rejects.toThrow(SessionErrEnum.revoked);
    await expect(authUserSession(refreshed.token)).rejects.toThrow(SessionErrEnum.contextChanged);
    await expect(userSessionTokenService.verifyRefresh(refreshed.refreshToken)).rejects.toThrow(
      SessionErrEnum.contextChanged
    );
    await expect(authUserSession(next.token)).resolves.toMatchObject({ userId });
    await expect(
      updatePassword({
        sessionId: authorization.sessionId,
        userId,
        loginSessionId: next.session.sessionId,
        newPassword: `another-${runId}`
      })
    ).rejects.toBeDefined();
    expect(await getUserSessionCount(userId)).toBe(1);
  });

  it('keeps the rekeyed device renewable when revoking other sessions fails', async () => {
    const current = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const other = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const sessionId = current.session.sessionId;
    const authorization = await createPasswordChangeSession({ userId, loginSessionId: sessionId });
    const next = await withUserLock(userId, async () => {
      const passwordUpdateTime = await updatePassword({
        sessionId: authorization.sessionId,
        userId,
        loginSessionId: sessionId,
        newPassword: 'rekey-' + runId
      });
      const scan = vi
        .spyOn(sessionTokenCache, 'listSessionIdsByUser')
        .mockRejectedValueOnce(new Error('Redis scan failed'));
      try {
        return await rekeyAfterPasswordChange({ userId, sessionId, passwordUpdateTime });
      } finally {
        scan.mockRestore();
      }
    });
    expect(next.session.createdAt).toBe(current.session.createdAt);
    expect(next.session.absoluteExpiresAt).toBe(current.session.absoluteExpiresAt);
    const refresh = (pair: SessionCredentials) =>
      request('/refresh', {
        method: 'POST',
        body: '{}',
        headers: { cookie: cookie(pair, false) }
      });
    await expect(authUserSession(other.token)).resolves.toMatchObject({ userId });
    expect((await refresh(other)).body.statusText).toBe(SessionErrEnum.revoked);
    expect((await refresh(next)).response.status).toBe(200);
    const switched = await withUserLock(userId, async () =>
      rekeyUserSession({
        sessionId,
        data: await getTeamSwitchSession({ userId, sessionId }),
        teamId,
        tmbId
      })
    );
    expect((await refresh(switched)).response.status).toBe(200);
  });

  it('blocks refresh and team rekey after a password commit misses Redis revocation', async () => {
    const first = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const second = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const authorization = await createPasswordChangeSession({
      userId,
      loginSessionId: first.session.sessionId
    });
    // 模拟事务已提交、进程在撤销 Redis 会话前中断。两台设备的旧凭证仍在 Redis。
    await updatePassword({
      sessionId: authorization.sessionId,
      userId,
      loginSessionId: first.session.sessionId,
      newPassword: 'lost-revocation-' + runId
    });

    await expect(authUserSession(first.token)).resolves.toMatchObject({ userId });
    const result = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: { cookie: cookie(first, false) }
    });
    expect(result.response.status).toBe(401);
    expect(result.body.statusText).toBe(SessionErrEnum.revoked);
    await expect(authUserSession(first.token)).rejects.toThrow(SessionErrEnum.revoked);
    await expect(
      withUserLock(userId, () =>
        getTeamSwitchSession({ userId, sessionId: second.session.sessionId })
      )
    ).rejects.toThrow(SessionErrEnum.revoked);
    expect(await getUserSessionCount(userId)).toBe(0);
  });

  it('rejects OAuth approval and exchange across a password change', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const codeVerifier = 'v'.repeat(64);
    const input = {
      clientId: OAUTH_CLI_CLIENT_ID,
      redirectUri: 'http://127.0.0.1:49220/callback',
      state: 'session-change-' + runId,
      codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      codeChallengeMethod: OAUTH_CODE_CHALLENGE_METHOD_S256,
      identity: { userId, teamId, tmbId, isRoot: false, credentialTime: pair.session.createdAt }
    } as const;
    const { redirectTo } = await oauthService.approveAuthorization(input);
    const authorization = await createPasswordChangeSession({
      userId,
      loginSessionId: pair.session.sessionId
    });
    await updatePassword({
      sessionId: authorization.sessionId,
      userId,
      loginSessionId: pair.session.sessionId,
      newPassword: 'oauth-' + runId
    });
    await expect(oauthService.approveAuthorization(input)).rejects.toThrow(
      OAuthErrEnum.accessDenied
    );
    await expect(
      oauthService.exchangeAuthorizationCode({
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        code: new URL(redirectTo).searchParams.get('code')!,
        codeVerifier
      })
    ).rejects.toThrow(OAuthErrEnum.accessDenied);
  });

  it('rejects stale credentials after contextVersion rekey with 409 contextChanged', async () => {
    const original = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const next = await withUserLock(userId, async () => {
      const sessionId = original.session.sessionId;
      const data = await getTeamSwitchSession({ userId, sessionId });
      return rekeyUserSession({ sessionId, data, teamId, tmbId });
    });
    for (const path of ['/business', '/refresh']) {
      const result = await request(path, {
        method: path === '/refresh' ? 'POST' : 'GET',
        ...(path === '/refresh' ? { body: '{}' } : {}),
        headers: { cookie: cookie(original) }
      });
      expect(result.response.status).toBe(409);
      expect(result.body.statusText).toBe(SessionErrEnum.contextChanged);
      expect(result.response.headers.getSetCookie()).toEqual([]);
    }
    const current = await request('/business', { headers: { cookie: cookie(next) } });
    expect(current.response.status).toBe(200);
  });

  it('never revives a device when HTTP logout races an HTTP refresh using the same Refresh', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const headers = {
      'x-fastgpt-session-transport': 'header',
      'x-fastgpt-refresh-token': pair.refreshToken
    };
    const [renewal, logout] = await Promise.all([
      fetch(`${baseUrl}/refresh`, { method: 'POST', headers }),
      fetch(`${baseUrl}/logout`, { method: 'POST', headers })
    ]);
    expect([200, 401]).toContain(renewal.status);
    expect(logout.status).toBe(200);
    expect(logout.headers.getSetCookie()).toEqual([]);
    await expect(sessionTokenCache.get(pair.session.sessionId)).resolves.toBeUndefined();
    const retry = await fetch(`${baseUrl}/refresh`, { method: 'POST', headers });
    expect(retry.status).toBe(401);
    expect(await getUserSessionCount(userId)).toBe(0);
  });

  it('evicts the oldest stable device without leaving a Refresh capable of reviving it', async () => {
    if (!global.systemInstanceConfig) throw new Error('Missing test instance configuration');
    const { security } = global.systemInstanceConfig;
    const originalLimit = security.maxLoginSession;
    try {
      security.maxLoginSession = 2;
      const first = await createUserSession({ userId, teamId, tmbId, isRoot: false });
      const second = await createUserSession({ userId, teamId, tmbId, isRoot: false });
      const third = await createUserSession({ userId, teamId, tmbId, isRoot: false });
      await vi.waitFor(async () => expect(await getUserSessionCount(userId)).toBe(2));
      await expect(authUserSession(first.token)).rejects.toThrow(SessionErrEnum.revoked);
      await expect(authUserSession(second.token)).resolves.toMatchObject({
        sessionId: second.session.sessionId
      });
      await expect(authUserSession(third.token)).resolves.toMatchObject({
        sessionId: third.session.sessionId
      });
      const retry = await request('/refresh', {
        method: 'POST',
        body: '{}',
        headers: { cookie: cookie(first) }
      });
      expect(retry.response.status).toBe(401);
      expect(retry.body.statusText).toBe(SessionErrEnum.revoked);
      expect(await getUserSessionCount(userId)).toBe(2);
    } finally {
      security.maxLoginSession = originalLimit;
    }
  });

  it('reports a real Redis connection loss as an internal failure without clearing credentials or revoking the Session', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const result = await request('/unavailable', { headers: { token: pair.token } });
    expect(result.response.status).toBe(500);
    expect(result.body.data?.executed).not.toBe(true);
    expect(Object.values(SessionErrEnum)).not.toContain(result.body.statusText);
    expect(result.response.headers.getSetCookie()).toEqual([]);
    await expect(authUserSession(pair.token)).resolves.toMatchObject({ userId });
  });

  it('rejects legacy single tokens and mismatched credential purposes while preserving API Key and rootkey auth', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const other = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    expect(await getUserSessionCount(userId)).toBe(2);
    await delUserAllSession(userId, [pair.session.sessionId]);
    expect(await getUserSessionCount(userId)).toBe(1);
    await expect(authUserSession(other.token)).rejects.toThrow(SessionErrEnum.revoked);
    await expect(authUserSession(pair.token)).resolves.toMatchObject({
      sessionId: pair.session.sessionId
    });
    const legacyCookie = await request('/business', {
      headers: { cookie: `fastgpt_token=${userId}:legacy` }
    });
    expect(legacyCookie.response.status).toBe(401);
    expect(legacyCookie.body.statusText).toBe(SessionErrEnum.accessMissing);
    const legacyHeader = await request('/business', {
      headers: { token: `${userId}:legacy` }
    });
    expect(legacyHeader.response.status).toBe(401);
    expect(legacyHeader.body.statusText).toBe(SessionErrEnum.accessInvalid);
    await expect(authUserSession(pair.session.sessionId)).rejects.toThrow(
      SessionErrEnum.accessInvalid
    );
    const rtBusiness = await request('/business', { headers: { token: pair.refreshToken } });
    expect(rtBusiness.response.status).toBe(401);
    expect(rtBusiness.body.statusText).toBe(SessionErrEnum.accessInvalid);
    const atRefresh = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: {
        cookie: `${SESSION_REFRESH_COOKIE_NAME}=${pair.token}`
      }
    });
    expect(atRefresh.body.statusText).toBe(SessionErrEnum.refreshInvalid);
    const apiKey = `fastgpt-session-test-${runId}`;
    await injectRepo(OpenApiRepoToken).create({
      data: { teamId, tmbId, apiKey, type: ApiKeyTypeEnum.personal }
    });
    const keyResult = await request('/key-business', {
      headers: { authorization: `Bearer ${apiKey}` }
    });
    expect(keyResult.body.data.userId).toBe(userId);
    const rootResult = await request('/root-business', {
      headers: { rootkey: serviceEnv.ROOT_KEY }
    });
    expect(rootResult.body.data.isRoot).toBe(true);
  });

  it('serializes bare withUserLock against concurrent refresh and revokes all devices despite a corrupt Redis record', async () => {
    const keep = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const victim = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const corruptId = `${userId}:corrupt-device`;
    await redisCacheAdapter.set({
      key: asRedisLogicalKey(`session-token:{${corruptId}}`),
      value: '{corrupt-json',
      ttlMs: 60_000
    });

    // 真实并发：bare withUserLock（模拟切团队/改密/禁用）与后台 /refresh 竞争同一用户锁，应串行等待而非 500。
    const [refreshRes, lockedOp] = await Promise.all([
      request('/refresh', {
        method: 'POST',
        body: '{}',
        headers: { cookie: cookie(keep) }
      }),
      withUserLock(userId, async () => {
        await delUserAllSession(userId, [keep.session.sessionId]);
        return 'revoked';
      })
    ]);
    expect(refreshRes.response.status).toBe(200);
    expect(refreshRes.body.data.session.sessionId).toBe(keep.session.sessionId);
    expect(lockedOp).toBe('revoked');

    // 坏记录不得中断全设备下线：其他正常设备与坏记录均被清掉，白名单设备仍可用。
    await expect(authUserSession(victim.token)).rejects.toThrow(SessionErrEnum.revoked);
    expect(
      await redisCacheAdapter.get(asRedisLogicalKey(`session-token:{${corruptId}}`))
    ).toBeNull();
    expect(await getUserSessionCount(userId)).toBe(1);
  });

  it('sets text/event-stream headers on pre-stream sseErrRes so expired Access triggers refresh and retry', async () => {
    const pair = await createUserSession({ userId, teamId, tmbId, isRoot: false });
    const stored = await sessionTokenCache.get(pair.session.sessionId);
    expect(stored).toBeDefined();
    // 直接将 Redis 中当前代次的 accessExpiresAt 改到过去，复现浏览器携带过期 AT 访问 SSE 接口。
    await redisCacheAdapter.evalScript({
      script: "return redis.call('HSET', KEYS[1], 'data', ARGV[1])",
      keys: [asRedisLogicalKey(`session-token:{${pair.session.sessionId}}`)],
      args: [JSON.stringify({ ...stored!, accessExpiresAt: Date.now() - 1_000 })]
    });

    const expiredRes = await fetch(`${baseUrl}/sse-business`, {
      headers: {
        [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE,
        cookie: cookie(pair)
      }
    });
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.headers.get('content-type')).toBe('text/event-stream;charset=utf-8');
    expect(expiredRes.headers.get('cache-control')).toBe('no-cache, no-transform');
    const expiredBody = await expiredRes.text();
    expect(expiredBody).toContain('event: error\n');
    expect(JSON.parse(expiredBody.split('data: ')[1].trim())).toMatchObject({
      statusText: SessionErrEnum.accessExpired
    });

    const renewed = await request('/refresh', {
      method: 'POST',
      body: '{}',
      headers: { cookie: cookie(pair, false) }
    });
    expect(renewed.response.status).toBe(200);
    const refreshedAccessCookie = renewed.response.headers
      .getSetCookie()
      .find((item) => item.startsWith(`${SESSION_ACCESS_COOKIE_NAME}=`))!
      .split(';')[0];

    const retriedRes = await fetch(`${baseUrl}/sse-business`, {
      headers: {
        [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE,
        cookie: refreshedAccessCookie
      }
    });
    expect(retriedRes.status).toBe(200);
    expect(retriedRes.headers.get('content-type')).toBe('text/event-stream;charset=utf-8');
    const retriedBody = await retriedRes.text();
    expect(retriedBody).toContain('event: answer\n');
    expect(JSON.parse(retriedBody.split('data: ')[1].trim())).toEqual({
      userId,
      sessionId: pair.session.sessionId
    });
  });
});
