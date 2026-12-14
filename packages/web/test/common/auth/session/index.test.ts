import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserSession, observeSessionHeader } from '../../../../common/auth/session';
import {
  isSessionLoginResponse,
  shouldCoordinateSession
} from '../../../../common/auth/session/request';
import type { SessionLifecycle } from '@fastgpt/global/support/user/session/type';
import { SESSION_API_PATH } from '@fastgpt/global/support/user/session/constants';

afterEach(() => {
  browserSession.stop();
  vi.unstubAllGlobals();
});

describe('browser login session observation', () => {
  it('records valid login metadata without issuing extra status requests and syncs on demand', async () => {
    vi.stubGlobal('window', {});
    const now = Date.now();
    const session: SessionLifecycle = {
      sessionId: 'user:device',
      contextVersion: 1,
      generation: 1,
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + 900_000,
      refreshExpiresAt: now + 604_800_000,
      absoluteExpiresAt: now + 2_592_000_000
    };
    const request = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ code: 200, data: { session } })));
    vi.stubGlobal('fetch', request);
    observeSessionHeader(JSON.stringify(session), { login: true });
    expect(browserSession.hasSession).toBe(true);
    expect(request).not.toHaveBeenCalled();

    await browserSession.synchronize();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`/api${SESSION_API_PATH}/status`),
      expect.objectContaining({
        method: 'GET',
        credentials: 'same-origin'
      })
    );
  });

  it('ignores malformed or null login metadata', () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('window', {});
    observeSessionHeader('{broken', { login: true });
    observeSessionHeader('{}', { login: true });
    observeSessionHeader('null', { login: true });
    expect(browserSession.hasSession).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [
      'third-party origin',
      'https://qifu-api.baidubce.com/ip/local',
      { origin: 'https://fastgpt.test' },
      false
    ],
    [
      'same-origin private API',
      'https://fastgpt.test/api/private',
      { origin: 'https://fastgpt.test' },
      true
    ],
    ['public initData', '/common/system/getInitData', {}, false],
    ['public model list', '/core/ai/model/list', {}, false],
    ['user model catalog', '/core/ai/model/catalog', {}, true],
    [
      'valid outLink body',
      '/core/ai/sandbox/getTicket',
      { data: { outLinkAuthData: { shareId: 's', outLinkUid: 'u' } } },
      false
    ],
    [
      'incomplete outLink body',
      '/core/ai/sandbox/getTicket',
      { data: { outLinkAuthData: { shareId: 's' } } },
      true
    ],
    [
      'valid outLink query',
      '/core/chat/outLink/init?outLinkAuthData=%7B%22shareId%22%3A%22s%22%2C%22outLinkUid%22%3A%22u%22%7D',
      {},
      false
    ],
    [
      'anonymous login code',
      '/proApi/support/user/inform/sendAuthCode',
      { data: { type: 'login' } },
      false
    ],
    [
      'anonymous register code',
      '/proApi/support/user/inform/sendAuthCode',
      { data: { type: 'register' } },
      false
    ],
    [
      'anonymous findPassword code',
      '/proApi/support/user/inform/sendAuthCode',
      { data: { type: 'findPassword' } },
      false
    ],
    [
      'authenticated bindNotification code',
      '/proApi/support/user/inform/sendAuthCode',
      { data: { type: 'bindNotification' } },
      true
    ],
    ['session route', '/support/user/account/session/refresh', {}, false],
    [
      'session oauth browser consent route',
      '/support/user/account/session/oauth/authorize/approve',
      {},
      true
    ],
    [
      'api key authorization header',
      '/core/app/list',
      { headers: { Authorization: 'Bearer key' } },
      false
    ]
  ])('decides session coordination for %s', (_label, url, options, expected) => {
    expect(shouldCoordinateSession(url, options)).toBe(expected);
  });

  it('recognizes login endpoints for session header observation', () => {
    expect(isSessionLoginResponse('/support/user/account/session/loginByPassword')).toBe(true);
    expect(isSessionLoginResponse('/proApi/support/user/account/session/login/oauth')).toBe(true);
    expect(isSessionLoginResponse('/support/user/account/password/update')).toBe(false);
  });
});
