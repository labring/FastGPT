import handler from '@/pages/api/core/app/mcpTools/getTools';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { processError } from '@fastgpt/service/common/response';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/response');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/core/app/mcpTools/getTools', () => {
  it('rejects empty or invalid url at parseApiInput boundary instead of throwing Invalid URL from MCPClient', async () => {
    const user = await getUser('test-user-mcp-get-tools');

    for (const url of ['', '   ', 'not-a-valid-url', 'b06d0e0366e7b7d43bc9b109e19f4691']) {
      const res = await Call(handler, {
        auth: user,
        body: {
          url,
          headerSecret: {}
        }
      });

      expect(getZodParseErrorInputSource(res.error)).toEqual({ inputSource: 'body' });
      expect(String(res.error?.message || '')).not.toContain('Invalid URL');
    }
  });

  it('rejects internal MCP url with UserConfigError so processError maps it to HTTP 400 without unexpected error logs', async () => {
    const user = await getUser('test-user-mcp-get-tools-internal');
    const logger = getLogger(LogCategories.HTTP.ERROR);
    const errorLog = vi.spyOn(logger, 'error');

    const res = await Call(handler, {
      auth: user,
      body: {
        url: 'http://localhost:3000/mcp',
        headerSecret: {}
      }
    });

    expect(res.error).toBeInstanceOf(UserConfigError);
    expect(String(res.error?.message || '')).toContain(PRIVATE_URL_TEXT);

    const processed = processError({
      error: res.error,
      url: '/api/core/app/mcpTools/getTools'
    });
    expect(processed.httpStatus).toBe(400);
    expect(processed.message).toContain(PRIVATE_URL_TEXT);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('propagates response close abort signal to MCPClient.getTools without logging stream failure', async () => {
    const user = await getUser('test-user-mcp-get-tools-abort');
    const httpErrorLog = vi.spyOn(getLogger(LogCategories.HTTP.ERROR), 'error');
    const started = Promise.withResolvers<AbortSignal | undefined>();

    vi.spyOn(MCPClient.prototype, 'getTools').mockImplementation(async (options) => {
      started.resolve(options?.signal);
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => {
            const abortError = new Error('Aborted');
            abortError.name = 'AbortError';
            reject(abortError);
          },
          { once: true }
        );
      });
    });

    const responseEmitter = new EventEmitter();
    const responseHeaders = new Map<string, unknown>();
    const res = Object.assign(responseEmitter, {
      writableEnded: false,
      writableFinished: false,
      destroyed: false,
      headersSent: false,
      statusCode: 200,
      setHeader: vi.fn((key: string, value: unknown) =>
        responseHeaders.set(key.toLowerCase(), value)
      ),
      getHeader: vi.fn((key: string) => responseHeaders.get(key.toLowerCase())),
      json: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
      status: vi.fn()
    });
    res.status.mockReturnValue(res);

    const requestPromise = handler(
      {
        method: 'POST',
        url: '/api/core/app/mcpTools/getTools',
        headers: {},
        auth: user,
        body: {
          url: 'https://example.com/mcp',
          headerSecret: {}
        },
        query: {}
      } as any,
      res as any
    );

    const signal = await started.promise;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    res.destroyed = true;
    res.emit('close');

    await requestPromise;

    expect(signal?.aborted).toBe(true);
    expect(httpErrorLog).not.toHaveBeenCalled();
  });
});
