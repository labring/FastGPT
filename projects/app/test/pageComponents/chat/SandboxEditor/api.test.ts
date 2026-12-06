import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionFetch } from '@fastgpt/web/common/auth/sessionFetch';
import { SessionCoordinator } from '@fastgpt/web/common/auth/sessionCoordinator';
import { downloadSandbox, readSandboxFile } from '@/pageComponents/chat/SandboxEditor/api';

const transport = vi.hoisted(() => ({
  raw: vi.fn(),
  beforeRequest: vi.fn(),
  refresh: vi.fn(),
  coordinator: null as SessionCoordinator | null
}));
vi.mock('@fastgpt/web/common/auth/session', () => {
  const coordinator = new SessionCoordinator({
    now: () => 0,
    request: async (path, init) => transport.refresh(path, init)
  });
  transport.coordinator = coordinator;
  const origBeforeRequest = coordinator.beforeRequest.bind(coordinator);
  coordinator.beforeRequest = (...args) => {
    transport.beforeRequest(...args);
    return origBeforeRequest(...args);
  };
  const sessionFetch = createSessionFetch({
    coordinator,
    fetchImpl: (...args) => transport.raw(...args)
  });
  return {
    fetchWithSession: ((input, init) =>
      sessionFetch(
        typeof input === 'string' && input.startsWith('/')
          ? new URL(input, window.location.href).toString()
          : input,
        init
      )) as typeof fetch
  };
});
vi.mock('@/web/common/api/request', () => ({ POST: vi.fn(), POSTRawFile: vi.fn() }));

const makeLifecycle = (generation: number, accessExpiresAt: number) => ({
  sessionId: '65f000000000000000000001:device',
  serverTime: 0,
  createdAt: 0,
  accessExpiresAt,
  refreshExpiresAt: 604_800_000,
  absoluteExpiresAt: 2_592_000_000,
  generation,
  contextVersion: 1
});

const anchor = { href: '', download: '', click: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  transport.coordinator?.stop();
  transport.coordinator?.observe(makeLifecycle(1, 30_000), { login: true });
  transport.refresh.mockImplementation(async () => ({
    session: makeLifecycle(2, 900_000)
  }));
  transport.raw.mockImplementation(async () => new Response('file bytes'));
  vi.stubGlobal('window', {
    location: { origin: 'https://fastgpt.test', href: 'https://fastgpt.test/chat' },
    URL: { createObjectURL: vi.fn(() => 'blob:file'), revokeObjectURL: vi.fn() }
  });
  vi.stubGlobal('document', {
    createElement: vi.fn(() => anchor),
    body: { appendChild: vi.fn(), removeChild: vi.fn() }
  });
});
afterEach(() => {
  transport.coordinator?.stop();
  vi.unstubAllGlobals();
});

describe('sandbox file transport', () => {
  it.each([
    { read: true, share: false },
    { read: false, share: false },
    { read: true, share: true },
    { read: false, share: true }
  ])(
    'renews user sessions and preserves explicit share auth: $read / $share',
    async ({ read, share }) => {
      const data = {
        appId: '65f000000000000000000001',
        chatId: 'chat-session',
        path: 'file.txt',
        ...(share ? { outLinkAuthData: { shareId: 'share-id', outLinkUid: 'visitor' } } : {})
      };
      if (read) expect(new TextDecoder().decode(await readSandboxFile(data))).toBe('file bytes');
      else {
        await downloadSandbox(data);
        expect(anchor.click).toHaveBeenCalledOnce();
      }
      expect(transport.raw).toHaveBeenCalledOnce();
      expect(transport.beforeRequest).toHaveBeenCalledTimes(share ? 0 : 1);
      expect(transport.refresh).toHaveBeenCalledTimes(share ? 0 : 1);
      const req = transport.raw.mock.calls[0][0] as Request;
      const reqUrl = new URL(req.url);
      expect(reqUrl.origin).toBe('https://fastgpt.test');
      expect(reqUrl.pathname).toBe('/api/core/ai/sandbox/download');
      const body = await req.json();
      expect(body.appId).toBe(share ? undefined : data.appId);
      expect(body.path).toBe('file.txt');
    }
  );
});
