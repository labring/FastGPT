import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authAgentSandboxProxy: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  keepaliveSandboxSession: vi.fn(),
  loggerError: vi.fn()
}));

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      log: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: mocks.loggerError
    })
  };
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/auth', () => ({
  authAgentSandboxProxy: mocks.authAgentSandboxProxy
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/session', () => ({
  keepaliveSandboxSession: mocks.keepaliveSandboxSession
}));

import type { NextApiRequest, NextApiResponse } from 'next';
import { SandboxSourceMissingError } from '@fastgpt/service/core/ai/sandbox/application/sourceGuard';
import { createNextHttpContext } from '@test/utils/httpFixture';
import handler from '@/pages/api/core/ai/sandbox/keepalive';

const createReq = () =>
  ({
    body: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1'
    }
  }) as any;

const createRes = () => {
  const res = {
    status: vi.fn(),
    json: vi.fn()
  };
  res.status.mockReturnValue(res);
  return res as any;
};

describe('sandbox keepalive API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1'
    });
    mocks.keepaliveSandboxSession.mockResolvedValue(undefined);
  });

  it('refreshes runtime sandbox without triggering archived restore', async () => {
    const req = createReq();

    await expect(handler(req, createRes())).resolves.toBeUndefined();

    expect(mocks.authAgentSandboxProxy).toHaveBeenCalledWith(req);
    expect(mocks.buildSandboxClientQueryFromChatSource).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1'
    });
    expect(mocks.keepaliveSandboxSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        userId: 'user-1',
        chatId: 'chat-1'
      })
    );
  });

  it('maps SandboxSourceMissingError to HTTP 404 without System unexpected error log while keeping infra failures as 500', async () => {
    const { createApiEntry } = await import('@fastgpt/service/common/http/entry');
    const { apiI18n } = await import('@/service/middleware/i18n');
    const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
      handler
    );

    const createKeepaliveContext = () =>
      createNextHttpContext({
        method: 'POST',
        url: '/api/core/ai/sandbox/keepalive',
        body: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-deleted',
          userId: 'user-1',
          chatId: 'chat-1'
        }
      });

    mocks.keepaliveSandboxSession.mockRejectedValueOnce(
      new SandboxSourceMissingError({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-deleted'
      })
    );
    const missingCtx = createKeepaliveContext();
    await wrapped(missingCtx.req, missingCtx.res);
    expect(missingCtx.res.statusCode).toBe(404);
    expect(missingCtx.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 404,
        message: 'Sandbox source is missing or deleted: app/app-deleted'
      })
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();

    const crossChunkMissingErr = Object.assign(
      new Error('Sandbox source is missing or deleted: app/app-deleted'),
      {
        [Symbol.for('fastgpt.SandboxSourceMissingError')]: true
      }
    );
    mocks.keepaliveSandboxSession.mockRejectedValueOnce(crossChunkMissingErr);
    const crossChunkCtx = createKeepaliveContext();
    await wrapped(crossChunkCtx.req, crossChunkCtx.res);
    expect(crossChunkCtx.res.statusCode).toBe(404);
    expect(mocks.loggerError).not.toHaveBeenCalled();

    mocks.keepaliveSandboxSession.mockRejectedValueOnce(new Error('Mongo connection failed'));
    const outageCtx = createKeepaliveContext();
    await wrapped(outageCtx.req, outageCtx.res);
    expect(outageCtx.res.statusCode).toBe(500);
    expect(mocks.loggerError).toHaveBeenCalledWith('System unexpected error', expect.anything());
  });
});
