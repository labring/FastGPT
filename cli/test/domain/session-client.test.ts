import { createProfileService } from '../../src/domain/profile/profile-service';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileConfigRepository } from '../../src/infra/config/config-repository';
import { createDefaultSecretStore } from '../../src/infra/secrets/secret-store';
import { createFastGptHttpClient } from '../../src/infra/http/fastgpt-http-client';
import { createSessionAwareClient } from '../../src/domain/auth/session-client';
import {
  decodeSessionCredential,
  encodeSessionCredential
} from '../../src/domain/auth/session-credentials';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import type { SessionLifecycle } from '@fastgpt/global/support/user/session/type';
import { CliNetworkError } from '../../src/shared/errors';

describe('CLI persisted dual-token session client', () => {
  const directories: string[] = [];

  const makeAuth = (accessTtlMs = 30_000) => {
    const now = Date.now();
    const session: SessionLifecycle = {
      sessionId: 'user:device',
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + accessTtlMs,
      refreshExpiresAt: now + 604_800_000,
      absoluteExpiresAt: now + 2_592_000_000,
      generation: 1,
      contextVersion: 1
    };
    return {
      authType: 'token' as const,
      secret: `at.user:device.1.1.${'a'.repeat(43)}`,
      refreshToken: `rt.user:device.1.1.${'b'.repeat(43)}`,
      session
    };
  };

  const rotatedPair = (session: SessionLifecycle) => ({
    token: `at.user:device.1.2.${'c'.repeat(43)}`,
    refreshToken: `rt.user:device.1.2.${'d'.repeat(43)}`,
    session: {
      ...session,
      generation: 2,
      accessExpiresAt: Date.now() + 900_000,
      refreshExpiresAt: session.refreshExpiresAt + 1_000
    }
  });

  const seedSession = async ({
    fetchFn,
    auth = makeAuth(),
    baseUrl = 'https://fastgpt.test/api',
    profileBaseUrl = 'https://fastgpt.test/api'
  }: {
    fetchFn: typeof fetch;
    auth?: ReturnType<typeof makeAuth>;
    baseUrl?: string;
    profileBaseUrl?: string;
  }) => {
    const configDir = await mkdtemp(join(tmpdir(), 'fastgpt-cli-session-'));
    directories.push(configDir);
    const configRepo = createFileConfigRepository({ configDir });
    const secretStore = createDefaultSecretStore({
      configDir,
      env: { FASTGPT_SECRET_STORE: 'file' }
    });
    await configRepo.write({
      schemaVersion: 1,
      currentProfile: 'default',
      profiles: {
        default: { baseUrl: profileBaseUrl, authType: 'token', updatedAt: Date.now() }
      }
    });
    await secretStore.setSecret('default', encodeSessionCredential(auth));
    const baseClient = createFastGptHttpClient({ baseUrl, cliVersion: 'test', fetchFn });
    const client = createSessionAwareClient({
      client: baseClient,
      profileBaseUrl,
      profileName: 'default',
      configRepo,
      secretStore
    });
    return { configDir, configRepo, secretStore, auth, baseClient, client };
  };

  afterEach(async () => {
    for (const directory of directories.splice(0))
      await rm(directory, { recursive: true, force: true });
  });

  it('rejects corrupt stored session envelopes instead of falling back to plaintext', () => {
    expect(() => decodeSessionCredential('fastgpt-session-v1:{broken')).toThrowError(
      expect.objectContaining({ code: 'AUTH_INVALID' })
    );
  });

  it.each(['baseUrl', 'contextVersion'] as const)(
    'refuses to send when persisted %s changed concurrently',
    async (mutation) => {
      const fetchFn = vi.fn();
      const { configRepo, secretStore, auth, client } = await seedSession({
        fetchFn,
        baseUrl: 'https://alias.fastgpt.test/api'
      });
      if (mutation === 'baseUrl') {
        const { config } = await configRepo.read();
        config.profiles.default.baseUrl = 'https://replacement.fastgpt.test/api';
        await configRepo.write(config);
      } else {
        await secretStore.setSecret(
          'default',
          encodeSessionCredential({
            ...auth,
            secret: `at.user:device.2.2.${'c'.repeat(43)}`,
            session: { ...auth.session, contextVersion: 2, generation: 2 }
          })
        );
      }
      await expect(client.request({ method: 'POST', path: '/write', auth })).rejects.toMatchObject({
        code: 'AUTH_CONFLICT'
      });
      expect(fetchFn).not.toHaveBeenCalled();
    }
  );

  it.each(['switch', 'baseUrl'] as const)(
    'serializes profile %s with a delayed automatic refresh',
    async (mutation) => {
      let release!: () => void;
      let arrived!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const auth = makeAuth();
      const next = rotatedPair(auth.session);
      const { configRepo, client } = await seedSession({
        auth,
        fetchFn: async (input) => {
          if ((input as Request).url.endsWith('/session/refresh')) {
            arrived();
            await held;
            return Response.json({ code: 200, data: { status: 'rotated', ...next } });
          }
          return Response.json({ code: 200, data: { ok: true } });
        }
      });
      const { config } = await configRepo.read();
      await configRepo.write({
        ...config,
        profiles: {
          ...config.profiles,
          prod: { baseUrl: 'https://prod.fastgpt.test/api', updatedAt: Date.now() }
        }
      });

      const reading = vi.spyOn(configRepo, 'read');
      const refreshing = client.request({ method: 'GET', path: '/whoami', auth });
      await started;
      const priorReads = reading.mock.calls.length;
      const service = createProfileService({ configRepo, env: {} });
      const changing =
        mutation === 'switch'
          ? service.switchProfile({ targetName: 'prod' })
          : service.setConfigValue({
              global: {
                allowInsecureHttp: false,
                insecure: false,
                format: 'json',
                quiet: true,
                color: false,
                raw: false
              },
              key: 'baseUrl',
              rawValue: 'https://updated.fastgpt.test/api'
            });
      try {
        expect(reading.mock.calls.length).toBe(priorReads);
      } finally {
        release();
        await Promise.allSettled([refreshing, changing]);
        reading.mockRestore();
      }
      await expect(refreshing).resolves.toEqual({ ok: true });
      await expect(changing).resolves.toMatchObject({ changed: true });
      const saved = (await configRepo.read()).config;
      expect(mutation === 'switch' ? saved.currentProfile : saved.profiles.default.baseUrl).toBe(
        mutation === 'switch' ? 'prod' : 'https://updated.fastgpt.test/api'
      );
      expect(saved.profiles.default.sessionExpiresAt).toBe(next.session.refreshExpiresAt);
    }
  );

  it('re-reads under a shared file lock so concurrent clients refresh once and save one complete pair', async () => {
    let refreshes = 0;
    const received: string[] = [];
    const auth = makeAuth();
    const next = rotatedPair(auth.session);
    const { configRepo, secretStore, baseClient, client } = await seedSession({
      auth,
      fetchFn: async (input) => {
        const request = input as Request;
        if (request.url.endsWith('/session/refresh')) {
          refreshes++;
          expect(request.headers.get('x-fastgpt-session-transport')).toBe('header');
          expect(request.headers.get('x-fastgpt-refresh-token')).toBe(auth.refreshToken);
          expect(request.headers.get('cookie')).toBeNull();
          expect(await request.text()).toBe('');
          return Response.json({ code: 200, data: { status: 'rotated', ...next } });
        }
        expect(request.headers.get('x-fastgpt-refresh-token')).toBeNull();
        expect(request.headers.get('cookie')).toBeNull();
        received.push(request.headers.get('token')!);
        return Response.json({ code: 200, data: { ok: true } });
      }
    });
    const peer = createSessionAwareClient({
      client: baseClient,
      profileName: 'default',
      configRepo,
      secretStore
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? client : peer).request({ method: 'GET', path: '/whoami', auth })
      )
    );
    expect(results.every((value) => (value as { ok: boolean }).ok)).toBe(true);
    expect(refreshes).toBe(1);
    expect(new Set(received)).toEqual(new Set([next.token]));
    expect(decodeSessionCredential((await secretStore.getSecret('default'))!)).toMatchObject({
      secret: next.token,
      refreshToken: next.refreshToken,
      session: { generation: 2 }
    });
    const publicConfig = await readFile(configRepo.getConfigPath(), 'utf8');
    expect(publicConfig).not.toContain(next.token);
    expect(publicConfig).not.toContain(next.refreshToken);
  });

  it('recovers a server-expired Access once and preserves the original write body', async () => {
    let refreshes = 0;
    const writes: unknown[] = [];
    const auth = makeAuth(900_000);
    const next = rotatedPair(auth.session);
    const { client } = await seedSession({
      auth,
      fetchFn: async (input) => {
        const request = input as Request;
        if (request.url.endsWith('/session/refresh')) {
          refreshes++;
          return Response.json({ code: 200, data: { status: 'rotated', ...next } });
        }
        writes.push(await request.json());
        return writes.length === 1
          ? Response.json({ code: 401, statusText: SessionErrEnum.accessExpired }, { status: 401 })
          : Response.json({ code: 200, data: { created: true } });
      }
    });
    await expect(
      client.request({
        method: 'POST',
        path: '/write',
        body: { requestId: 'one-business-operation' },
        auth
      })
    ).resolves.toEqual({ created: true });
    expect(writes).toEqual([
      { requestId: 'one-business-operation' },
      { requestId: 'one-business-operation' }
    ]);
    expect(refreshes).toBe(1);
  });

  it.each(['network', '503'] as const)(
    'keeps using a still-valid Access during transient %s pre-refresh failure and backs off across clients',
    async (failure) => {
      let refreshes = 0;
      let requests = 0;
      let rejectBusiness = false;
      const { configRepo, secretStore, auth, baseClient, client } = await seedSession({
        fetchFn: async (input) => {
          if ((input as Request).url.endsWith('/session/refresh')) {
            refreshes++;
            if (failure === 'network') throw new CliNetworkError('Temporary connection failure');
            return Response.json({ code: 503, message: 'Temporary outage' }, { status: 503 });
          }
          requests++;
          if (rejectBusiness)
            return Response.json(
              { code: 401, statusText: SessionErrEnum.accessExpired },
              { status: 401 }
            );
          return Response.json({ code: 200, data: { ok: true } });
        }
      });
      const peer = createSessionAwareClient({
        client: baseClient,
        profileName: 'default',
        configRepo,
        secretStore
      });
      await expect(client.request({ method: 'GET', path: '/whoami', auth })).resolves.toEqual({
        ok: true
      });
      await expect(peer.request({ method: 'GET', path: '/whoami', auth })).resolves.toEqual({
        ok: true
      });
      expect(refreshes).toBe(1);
      expect(requests).toBe(2);
      expect(decodeSessionCredential((await secretStore.getSecret('default'))!).secret).toBe(
        auth.secret
      );
      rejectBusiness = true;
      await expect(peer.request({ method: 'POST', path: '/write', auth })).rejects.toMatchObject({
        code: 'NETWORK_ERROR'
      });
      expect(refreshes).toBe(1);
    }
  );

  it('retries streamSse once on pre-emission access expiration and never replays after data emission', async () => {
    let refreshes = 0;
    let streamCalls = 0;
    const auth = makeAuth(900_000);
    const next = rotatedPair(auth.session);
    const { client } = await seedSession({
      auth,
      fetchFn: async (input) => {
        const request = input as Request;
        if (request.url.endsWith('/session/refresh')) {
          refreshes++;
          return Response.json({ code: 200, data: { status: 'rotated', ...next } });
        }
        streamCalls++;
        if (streamCalls === 1) {
          return new Response(
            `event: error\ndata: ${JSON.stringify({ statusText: SessionErrEnum.accessExpired })}\n\n`,
            { headers: { 'content-type': 'text/event-stream' } }
          );
        }
        return new Response(
          `event: answer\ndata: ok\n\nevent: error\ndata: ${JSON.stringify({ statusText: SessionErrEnum.accessExpired })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
    });
    const events: Array<{ event?: string; data: string }> = [];
    for await (const event of client.streamSse({ path: '/v2/chat/completions', body: {}, auth })) {
      events.push(event);
    }
    expect(refreshes).toBe(1);
    expect(streamCalls).toBe(2);
    expect(events.map((e) => e.event)).toEqual(['answer', 'error']);
  });

  it.each([true, false] as const)(
    'rejects unknown refresh status and preserves stored credentials (withTokenPair=%s)',
    async (withTokenPair) => {
      const auth = makeAuth(900_000);
      const next = rotatedPair(auth.session);
      let calls = 0;
      const { secretStore, client } = await seedSession({
        auth,
        fetchFn: async (input) => {
          const request = input as Request;
          if (request.url.endsWith('/session/refresh')) {
            return Response.json({
              code: 200,
              data: withTokenPair
                ? { status: 'future_refresh_status', ...next }
                : { status: 'future_refresh_status', session: next.session }
            });
          }
          calls += 1;
          return Response.json(
            { code: 401, statusText: SessionErrEnum.accessExpired },
            { status: 401 }
          );
        }
      });

      await expect(client.request({ method: 'GET', path: '/whoami', auth })).rejects.toThrow();
      expect(calls).toBe(1);
      expect(decodeSessionCredential((await secretStore.getSecret('default'))!)).toMatchObject({
        secret: auth.secret,
        refreshToken: auth.refreshToken,
        session: { generation: 1 }
      });
    }
  );
});
