import { describe, expect, it, vi } from 'vitest';
import { SESSION_CONTEXT_HEADER_NAME } from '@fastgpt/global/support/user/session/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { createSessionFetch } from '@fastgpt/web/common/auth/session/fetch';
import { SessionCoordinator } from '@fastgpt/web/common/auth/session/coordinator';
import type { SessionLifecycle } from '@fastgpt/global/support/user/session/type';

describe('session-aware fetch and SSE handshake', () => {
  const makeSession = (overrides: Partial<SessionLifecycle> = {}): SessionLifecycle => ({
    sessionId: 'user:device',
    serverTime: 1000,
    createdAt: 1000,
    accessExpiresAt: 901_000,
    refreshExpiresAt: 1_000_000,
    absoluteExpiresAt: 2_000_000,
    generation: 1,
    contextVersion: 1,
    ...overrides
  });

  const createCoordinator = (onRefresh: () => void) =>
    new SessionCoordinator({
      now: () => 0,
      request: async () => {
        onRefresh();
        return { session: makeSession({ generation: 2 }) };
      }
    });

  it('aborts cleanly before sending when caller signal is already aborted', async () => {
    const coordinator = new SessionCoordinator({
      now: () => 0,
      request: async () => ({ session: makeSession() })
    });
    coordinator.observe(makeSession());
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ready'));
    const fetcher = createSessionFetch({ coordinator, fetchImpl });

    const canceled = new AbortController();
    const reason = new Error('caller canceled');
    canceled.abort(reason);
    await expect(
      fetcher('https://fastgpt.test/api/private', { signal: canceled.signal })
    ).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['body', 'query'] as const)(
    'does not bind independent share %s requests to a stopped user session',
    async (transport) => {
      const coordinator = new SessionCoordinator({
        request: async () => {
          throw new Error('must not refresh');
        }
      });
      coordinator.stop();
      const auth = { shareId: 'share', outLinkUid: 'viewer' };
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response('event: answer\ndata: shared\n\n')
      );
      const fetcher = createSessionFetch({ coordinator, fetchImpl });
      const response = await fetcher(
        transport === 'query'
          ? `https://fastgpt.test/api/core/chat/resume?outLinkAuthData=${encodeURIComponent(JSON.stringify(auth))}`
          : 'https://fastgpt.test/api/v2/chat/completions',
        transport === 'body'
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ outLinkAuthData: auth })
            }
          : {}
      );
      expect(await response.text()).toContain('shared');
      expect(fetchImpl).toHaveBeenCalledOnce();
      if (transport === 'body') {
        expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
          outLinkAuthData: auth
        });
      }
      await expect(
        fetcher('https://fastgpt.test/api/v2/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ outLinkAuthData: { shareId: 'incomplete' } })
        })
      ).rejects.toThrow('context changed');
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  );

  it.each(['json', 'sse'] as const)(
    'recovers %s Access rejection before any business event and sends the same body once more',
    async (type) => {
      let refreshes = 0;
      const bodies: string[] = [];
      const coordinator = createCoordinator(() => {
        refreshes++;
      });
      const fetcher = createSessionFetch({
        coordinator,
        fetchImpl: async (input) => {
          const req = input as Request;
          bodies.push(await req.text());
          if (bodies.length === 1) {
            const error = { code: 401, statusText: SessionErrEnum.accessExpired };
            return type === 'json'
              ? new Response(JSON.stringify(error), {
                  status: 401,
                  headers: { 'content-type': 'application/json' }
                })
              : new Response(`event: error\ndata: ${JSON.stringify(error)}\n\n`, {
                  headers: { 'content-type': 'text/event-stream' }
                });
          }
          return new Response('event: answer\ndata: once\n\n', {
            headers: { 'content-type': 'text/event-stream' }
          });
        }
      });
      const response = await fetcher('https://fastgpt.test/chat', {
        method: 'POST',
        body: '{"requestId":"same-round"}'
      });
      expect(await response.text()).toContain('data: once');
      expect(bodies).toEqual(['{"requestId":"same-round"}', '{"requestId":"same-round"}']);
      expect(refreshes).toBe(1);
    }
  );

  it('forwards a started stream including later errors without submitting the business again', async () => {
    let calls = 0;
    let refreshes = 0;
    const content = `event: answer\ndata: charged-once\n\nevent: error\ndata: ${JSON.stringify({ statusText: SessionErrEnum.accessExpired })}\n\n`;
    const fetcher = createSessionFetch({
      coordinator: createCoordinator(() => {
        refreshes++;
      }),
      fetchImpl: async () => {
        calls++;
        return new Response(content, { headers: { 'content-type': 'text/event-stream' } });
      }
    });
    expect(await (await fetcher('https://fastgpt.test/chat')).text()).toBe(content);
    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
  });

  it('sends page session context header and triggers reload without retry on 409 contextChanged', async () => {
    const onContextChanged = vi.fn();
    const coordinator = new SessionCoordinator({
      now: () => 0,
      onContextChanged,
      request: vi.fn()
    });
    coordinator.observe(makeSession({ contextVersion: 2 }));
    let observedHeader: string | null = null;
    const send = vi.fn(async (input: RequestInfo | URL) => {
      observedHeader = (input as Request).headers.get(SESSION_CONTEXT_HEADER_NAME);
      return new Response(
        JSON.stringify({ code: 409, statusText: SessionErrEnum.contextChanged }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      );
    });
    const fetcher = createSessionFetch({ coordinator, fetchImpl: send });

    await expect(
      fetcher('https://fastgpt.test/api/core/app/create', { method: 'POST', body: '{}' })
    ).rejects.toThrow('context changed');
    expect(observedHeader).toBe('user:device:2');
    expect(send).toHaveBeenCalledTimes(1);
    expect(onContextChanged).toHaveBeenCalledTimes(1);
  });
});
