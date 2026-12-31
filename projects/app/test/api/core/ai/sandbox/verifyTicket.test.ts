import { validateHeaderValue } from 'node:http';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import jwt from 'jsonwebtoken';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authAgentSandboxProxy: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  exec: vi.fn(),
  getEndpoint: vi.fn(),
  getSandboxClient: vi.fn(),
  loggerDebug: vi.fn(),
  loggerInfo: vi.fn(),
  loggerError: vi.fn(),
  nextApiOptions: new Map<string, unknown>(),
  readFiles: vi.fn(),
  resolveSandboxPreviewSession: vi.fn()
}));

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      log: vi.fn(),
      debug: mocks.loggerDebug,
      info: mocks.loggerInfo,
      warn: vi.fn(),
      error: mocks.loggerError
    })
  };
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler, options) => {
    mocks.nextApiOptions.set('opts', options);
    return handler;
  })
}));

vi.mock('@/service/core/sandbox/auth', () => ({
  authAgentSandboxProxy: mocks.authAgentSandboxProxy
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient: mocks.getSandboxClient
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/preview', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/application/preview')
  >()),
  resolveSandboxPreviewSession: mocks.resolveSandboxPreviewSession
}));

import type { NextApiRequest, NextApiResponse } from 'next';
import type { SandboxVerifyTicketResponse } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { ApiHttpError, isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { invalidateIdeAgentPasswordCache } from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import { SandboxPreviewSessionInvalidError } from '@fastgpt/service/core/ai/sandbox/application/preview';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import apiHandler from '@/pages/api/core/ai/sandbox/verifyTicket';

// NextAPI 在本文件中返回原始业务 handler，调用时无需 HTTP response 参数。
const handler = apiHandler as (
  req: Parameters<typeof apiHandler>[0],
  res?: { setHeader: (name: string, value: string) => void }
) => Promise<SandboxVerifyTicketResponse>;

const getRejectedError = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    throw new Error('Expected promise to reject');
  } catch (error: unknown) {
    return error;
  }
};

const secret = 'preview-secret-1234567890-1234567890';

const createTicket = (channel: 'fs' | 'terminal', permission = 'read') =>
  jwt.sign(
    {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1',
      teamId: 'team-1',
      channel,
      permission
    },
    secret,
    { expiresIn: 60 }
  );

const createReq = (ticket: string) => ({ query: { ticket }, headers: {} }) as any;
const previewSandboxId = 'app-0123456789abcdef';
const previewSessionId = 'a12345678901234567890123';
const createPreviewReq = () =>
  ({ query: {}, headers: { 'x-sandbox-preview-session': previewSessionId } }) as any;
const previewContext = {
  sandboxId: previewSandboxId,
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1',
  chatId: 'chat-1'
};

describe('sandbox verifyTicket API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateIdeAgentPasswordCache();
    mocks.authAgentSandboxProxy.mockReturnValue(secret);
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({ sandboxId: 'sandbox-1' });
    mocks.resolveSandboxPreviewSession.mockResolvedValue(previewContext);
    mocks.getEndpoint.mockResolvedValue({ url: 'http://sandbox.internal' });
    mocks.readFiles.mockResolvedValue([
      {
        path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
        content: Uint8Array.from(Buffer.from('ide-agent-secret\n')),
        error: null
      }
    ]);
    mocks.getSandboxClient.mockImplementation(async (query: { sandboxId: string }) => ({
      getSandboxId: () => query.sandboxId,
      exec: mocks.exec,
      runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      opensandbox: {
        id: `remote-${query.sandboxId}`,
        getEndpoint: mocks.getEndpoint,
        readFiles: mocks.readFiles
      }
    }));
  });

  it.each([previewSessionId, `${previewSandboxId}:${previewSessionId}`])(
    'resolves preview credential %s to the read-only HTTP listener',
    async (credential) => {
      const req = createPreviewReq();
      req.headers['x-sandbox-preview-session'] = credential;
      const res = await handler(req);
      expect(res).toMatchObject({
        sandbox_url: 'http://sandbox.internal',
        upstream_headers: {
          'x-fastgpt-agent-token': 'ide-agent-secret'
        }
      });
      expect('agent_token' in res).toBe(false);

      expect(mocks.exec).not.toHaveBeenCalled();
      expect(mocks.resolveSandboxPreviewSession).toHaveBeenCalledWith(credential);
      expect(mocks.getSandboxClient).toHaveBeenCalledWith(previewContext);
      expect(mocks.getEndpoint).toHaveBeenCalledWith(1319);
    }
  );

  it('keeps WebSocket tickets on the existing IDE Agent listener and forwards upstream_headers', async () => {
    mocks.getEndpoint.mockResolvedValueOnce({
      url: 'http://sandbox.internal/proxy/1318',
      headers: {
        'OPEN-SANDBOX-API-KEY': 'osb-key',
        'X-Sandbox-Token': 'ep-token'
      }
    });

    const res = await handler(createReq(createTicket('fs')));
    expect(res).toMatchObject({
      sandbox_url: 'http://sandbox.internal/proxy/1318',
      upstream_headers: {
        'OPEN-SANDBOX-API-KEY': 'osb-key',
        'X-Sandbox-Token': 'ep-token',
        'x-fastgpt-agent-token': 'ide-agent-secret'
      },
      ws_limits: { max_message_bytes: 64 * 1024 * 1024, max_frame_bytes: 16 * 1024 * 1024 }
    });
    expect('agent_token' in res).toBe(false);
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(mocks.getEndpoint).toHaveBeenCalledWith(1318);
  });

  it('prefers the preview session header over the WebSocket ticket query', async () => {
    const req = createPreviewReq();
    req.query.ticket = 'invalid-legacy-ticket';

    await expect(handler(req)).resolves.toMatchObject({
      sandbox_url: 'http://sandbox.internal'
    });
    expect(mocks.getEndpoint).toHaveBeenCalledWith(1319);
  });

  it('attaches ASCII-serialized x-preview-error-url and maps invalid/expired preview session to 401 ApiHttpError', async () => {
    const prevPublicUrl = getTestInstanceConfig().site.publicUrl;
    getTestInstanceConfig().site.publicUrl = 'https://示例.test/站点/';
    const setHeader = vi.fn();

    try {
      mocks.resolveSandboxPreviewSession.mockRejectedValueOnce(
        new SandboxPreviewSessionInvalidError('Invalid or expired sandbox preview session')
      );
      const invalidErr = await getRejectedError(handler(createPreviewReq(), { setHeader }));
      expect(invalidErr).toBeInstanceOf(ApiHttpError);
      expect(invalidErr).toMatchObject({
        statusCode: 401,
        message: 'Invalid or expired sandbox preview session'
      });
      const expectedUrl = 'https://xn--fsq092h.test/%E7%AB%99%E7%82%B9/error/link';
      expect(() => validateHeaderValue('x-preview-error-url', expectedUrl)).not.toThrow();
      expect(setHeader).toHaveBeenCalledWith('x-preview-error-url', expectedUrl);
      expect(mocks.getSandboxClient).not.toHaveBeenCalled();

      // 未传入 res 或跨 chunk Symbol 标识的过期错误同样映射为 401，不退化为 500。
      const crossChunkErr = Object.assign(new Error('Invalid or expired sandbox preview session'), {
        [Symbol.for('fastgpt.SandboxPreviewSessionInvalidError')]: true
      });
      mocks.resolveSandboxPreviewSession.mockRejectedValueOnce(crossChunkErr);
      const errWithoutRes = await getRejectedError(handler(createPreviewReq()));
      expect(isApiHttpError(errWithoutRes)).toBe(true);
      expect(errWithoutRes).toMatchObject({
        statusCode: 401,
        message: 'Invalid or expired sandbox preview session'
      });

      // Redis 故障与有效会话端点故障保持原始异常并按 500 处理，不附加过期跳转头
      setHeader.mockClear();
      mocks.resolveSandboxPreviewSession.mockRejectedValueOnce(new Error('Redis down'));
      const redisErr = await getRejectedError(handler(createPreviewReq(), { setHeader }));
      expect(isApiHttpError(redisErr)).toBe(false);
      expect(redisErr).toBeInstanceOf(Error);
      expect((redisErr as Error).message).toBe('Redis down');
      mocks.getEndpoint.mockRejectedValueOnce(new Error('IDE Agent unavailable'));
      const endpointErr = await getRejectedError(handler(createPreviewReq(), { setHeader }));
      expect(isApiHttpError(endpointErr)).toBe(false);
      expect(endpointErr).toBeInstanceOf(Error);
      expect((endpointErr as Error).message).toContain('IDE Agent');
      expect(setHeader).not.toHaveBeenCalled();
    } finally {
      getTestInstanceConfig().site.publicUrl = prevPublicUrl;
    }
  });

  it('responds 401 with x-preview-error-url and without System unexpected error log through createApiEntry', async () => {
    const { createApiEntry } = await import('@fastgpt/service/common/http/entry');
    const prevPublicUrl = getTestInstanceConfig().site.publicUrl;
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';

    const createVerifyTicketContext = () =>
      createNextHttpContext({
        method: 'GET',
        url: '/api/core/ai/sandbox/verifyTicket',
        headers: { 'x-sandbox-preview-session': previewSessionId }
      });

    try {
      const { apiI18n } = await import('@/service/middleware/i18n');
      const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
        apiHandler
      );

      mocks.resolveSandboxPreviewSession.mockRejectedValueOnce(
        new SandboxPreviewSessionInvalidError('Invalid or expired sandbox preview session')
      );
      const expiredCtx = createVerifyTicketContext();
      await wrapped(expiredCtx.req, expiredCtx.res);
      expect(expiredCtx.res.statusCode).toBe(401);
      expect(expiredCtx.res.getHeader('x-preview-error-url')).toBe(
        'https://app.example.com/error/link'
      );
      expect(expiredCtx.res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 401,
          message: 'Invalid or expired sandbox preview session'
        })
      );
      expect(mocks.loggerError).not.toHaveBeenCalled();

      // Redis 真实异常仍走 500 并记录 System unexpected error
      mocks.resolveSandboxPreviewSession.mockRejectedValueOnce(new Error('Redis down'));
      const outageCtx = createVerifyTicketContext();
      await wrapped(outageCtx.req, outageCtx.res);
      expect(outageCtx.res.statusCode).toBe(500);
      expect(outageCtx.res.getHeader('x-preview-error-url')).toBeUndefined();
      expect(mocks.loggerError).toHaveBeenCalledWith('System unexpected error', expect.anything());
    } finally {
      getTestInstanceConfig().site.publicUrl = prevPublicUrl;
    }
  });

  it.each(['', '   '])(
    'rejects empty preview session header %j with ApiRequestInputParseError',
    async (badSession) => {
      await expect(
        handler({
          query: { ticket: createTicket('fs') },
          headers: { 'x-sandbox-preview-session': badSession }
        } as any)
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
      expect(mocks.resolveSandboxPreviewSession).not.toHaveBeenCalled();
      expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    }
  );

  it('rejects requests without a WebSocket ticket or preview session', async () => {
    await expect(handler({ query: {}, headers: {} } as any)).rejects.toBeInstanceOf(
      ApiRequestInputParseError
    );
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
  });

  it('rejects forged WebSocket tickets with HTTP 401 ApiHttpError', async () => {
    await expect(handler(createReq('invalid.jwt.token'))).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid ticket signature'
    });
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
  });

  it('recovers and retries getEndpoint via real SandboxClient.runWithRecovery on recoverable error', async () => {
    const { SandboxClient } = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/sandbox/application/runtime/client')
    >('@fastgpt/service/core/ai/sandbox/application/runtime/client');
    const query = {
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1'
    };
    const brokenSandbox = {
      id: 'remote-sandbox-1',
      close: vi.fn(async () => undefined),
      getEndpoint: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })),
      readFiles: mocks.readFiles
    };
    const recoveredSandbox = {
      id: 'remote-sandbox-2',
      close: vi.fn(async () => undefined),
      getEndpoint: vi.fn().mockResolvedValue({ url: 'http://recovered-sandbox.internal' }),
      readFiles: mocks.readFiles
    };
    const initialRuntime = {
      resource: { ...query, provider: 'opensandbox', status: 'running', teamId: 'team-1' },
      opensandbox: brokenSandbox
    } as any;
    const recoveredRuntime = {
      resource: { ...query, provider: 'opensandbox', status: 'running', teamId: 'team-1' },
      opensandbox: recoveredSandbox
    } as any;
    let currentRuntime = initialRuntime;
    const prepare = vi.fn(async (_conn: unknown, options?: { verifyHealth?: boolean }) => {
      if (options?.verifyHealth) {
        currentRuntime = recoveredRuntime;
      }
      return currentRuntime;
    });
    const realClient = new SandboxClient({
      query,
      runtime: initialRuntime,
      prepare
    });
    mocks.getSandboxClient.mockResolvedValueOnce(realClient);

    await expect(handler(createReq(createTicket('fs')))).resolves.toMatchObject({
      sandbox_url: 'http://recovered-sandbox.internal',
      upstream_headers: {
        'x-fastgpt-agent-token': 'ide-agent-secret'
      }
    });

    expect(prepare).toHaveBeenCalledWith(expect.anything(), { verifyHealth: true });
    expect(brokenSandbox.close).toHaveBeenCalled();
    expect(recoveredSandbox.getEndpoint).toHaveBeenCalledWith(1318);
  });

  it('bypasses the in-memory ideAgent password cache when forceRefresh=true', async () => {
    await expect(handler(createReq(createTicket('fs')))).resolves.toMatchObject({
      upstream_headers: {
        'x-fastgpt-agent-token': 'ide-agent-secret'
      }
    });
    expect(mocks.readFiles).toHaveBeenCalledTimes(1);

    mocks.readFiles.mockResolvedValueOnce([
      {
        path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
        content: Uint8Array.from(Buffer.from('rotated-agent-secret\n')),
        error: null
      }
    ]);

    // 未带 forceRefresh 时继续命中 30s 进程内缓存。
    await expect(handler(createReq(createTicket('fs')))).resolves.toMatchObject({
      upstream_headers: {
        'x-fastgpt-agent-token': 'ide-agent-secret'
      }
    });
    expect(mocks.readFiles).toHaveBeenCalledTimes(1);

    // 携带 forceRefresh=true 后主动失效缓存并读取最新密码。
    await expect(
      handler({
        query: { ticket: createTicket('fs'), forceRefresh: 'true' },
        headers: {}
      } as any)
    ).resolves.toMatchObject({
      upstream_headers: {
        'x-fastgpt-agent-token': 'rotated-agent-secret'
      }
    });
    expect(mocks.readFiles).toHaveBeenCalledTimes(2);
  });

  it('immediately rethrows recoverable readFiles errors from ideAgent without polling 50 times', async () => {
    mocks.readFiles.mockResolvedValueOnce([
      {
        path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
        content: new Uint8Array(),
        error: Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
      }
    ]);

    await expect(handler(createReq(createTicket('fs')))).rejects.toThrow(
      'Failed to read IDE Agent password'
    );
    expect(mocks.readFiles).toHaveBeenCalledTimes(1);
  });

  it('computes fail-closed downloadOnly for preview sessions and omits it for WS tickets', async () => {
    const config = getTestInstanceConfig();
    const prev = [
      config.site.publicUrl,
      config.site.customApiDomain,
      config.subservice.agentSandbox.proxy.previewUrl
    ] as const;
    onTestFinished(() => {
      [
        config.site.publicUrl,
        config.site.customApiDomain,
        config.subservice.agentSandbox.proxy.previewUrl
      ] = prev;
    });
    config.site.publicUrl = 'https://app.example.com';
    config.site.customApiDomain = '';
    config.subservice.agentSandbox.proxy.previewUrl = 'https://preview.example.com:8443/sandbox';

    expect((await handler(createReq(createTicket('fs')))).downloadOnly).toBeUndefined();
    const callPreview = (inboundHost?: string | string[]) => {
      const req = createPreviewReq();
      if (inboundHost !== undefined) req.headers['x-proxy-request-host'] = inboundHost;
      return handler(req);
    };

    await expect(callPreview('preview.example.com:8443')).resolves.toMatchObject({
      downloadOnly: false
    });
    mocks.resolveSandboxPreviewSession.mockResolvedValueOnce({
      ...previewContext,
      downloadOnly: true
    });
    await expect(callPreview('preview.example.com:8443')).resolves.toMatchObject({
      downloadOnly: true
    });
    for (const badHost of [
      undefined,
      'app.example.com',
      'preview.example.com',
      'app.example.com, preview.example.com:8443',
      ['app.example.com', 'preview.example.com:8443']
    ]) {
      await expect(callPreview(badHost)).resolves.toMatchObject({ downloadOnly: true });
    }
    config.site.publicUrl = 'https://preview.example.com';
    await expect(callPreview('preview.example.com:8443')).resolves.toMatchObject({
      downloadOnly: true
    });
    config.site.publicUrl = '';
    config.site.customApiDomain = 'https://api.example.com';
    config.subservice.agentSandbox.proxy.previewUrl = 'https://app.example.com/sandbox';
    await expect(callPreview('app.example.com')).resolves.toMatchObject({ downloadOnly: true });
  });

  it('configures NextAPI to redact ticket query parameter from logs (R5)', async () => {
    expect(mocks.nextApiOptions.get('opts')).toEqual({ redactQueryParams: ['ticket'] });
    const { createApiEntry } = await import('@fastgpt/service/common/http/entry');
    const { apiI18n } = await import('@/service/middleware/i18n');
    const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({
      requestI18n: apiI18n,
      redactQueryParams: ['ticket']
    })(apiHandler);
    const ticket = createTicket('fs');
    const ctx = createNextHttpContext({
      method: 'GET',
      url: `/api/core/ai/sandbox/verifyTicket?ticket=${ticket}&forceRefresh=false`,
      query: { ticket, forceRefresh: 'false' }
    });
    await wrapped(ctx.req, ctx.res);
    const logged = JSON.stringify([
      ...mocks.loggerDebug.mock.calls,
      ...mocks.loggerInfo.mock.calls,
      ...mocks.loggerError.mock.calls
    ]);
    expect(logged).not.toContain(ticket);
    expect(logged).toContain('ticket=REDACTED');
  });
});
