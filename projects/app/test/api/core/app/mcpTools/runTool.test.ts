import handler from '@/pages/api/core/app/mcpTools/runTool';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import { getUser } from '@test/datas/users';
import { createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/core/app/mcpTools/runTool', () => {
  it('propagates response close abort signal to MCPClient.toolCall and exits cleanly', async () => {
    const user = await getUser('test-user-mcp-run-tool-abort');
    const started = Promise.withResolvers<AbortSignal | undefined>();

    vi.spyOn(MCPClient.prototype, 'toolCall').mockImplementation(async (options) => {
      started.resolve(options.signal);
      return await new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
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

    const { req: baseReq, res } = createStreamingNextHttpContext({
      method: 'POST',
      url: '/api/core/app/mcpTools/runTool',
      body: {
        url: 'https://203.0.113.10/mcp',
        toolName: 'search',
        params: { query: 'hello' },
        headerSecret: {}
      }
    });
    const req: ApiRequestProps = Object.assign(baseReq, { auth: user });

    const requestPromise = handler(req, res);

    const signal = await started.promise;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    res.destroy();

    const response = await requestPromise;

    expect(signal?.aborted).toBe(true);
    expect(response).toEqual({ code: 200, data: undefined });
  });

  it('rethrows non-abort errors even when the response closes concurrently', async () => {
    const user = await getUser('test-user-mcp-run-tool-non-abort');
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const unexpectedError = new Error('Unexpected MCP tool failure');

    vi.spyOn(MCPClient.prototype, 'toolCall').mockImplementation(async (options) => {
      started.resolve(options.signal);
      return await new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(unexpectedError), { once: true });
      });
    });

    const { req: baseReq, res } = createStreamingNextHttpContext({
      method: 'POST',
      url: '/api/core/app/mcpTools/runTool',
      body: {
        url: 'https://203.0.113.10/mcp',
        toolName: 'search',
        params: { query: 'hello' },
        headerSecret: {}
      }
    });
    const req: ApiRequestProps = Object.assign(baseReq, { auth: user });

    const requestPromise = handler(req, res);

    const signal = await started.promise;
    expect(signal?.aborted).toBe(false);

    res.destroy();

    const response = await requestPromise;

    expect(signal?.aborted).toBe(true);
    expect(response).toMatchObject({ code: 500, error: unexpectedError });
  });
});
