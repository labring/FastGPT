import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request } from 'node:http';
import { PassThrough } from 'node:stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { apiI18n } from '@/service/middleware/i18n';
import { serviceEnv } from '@fastgpt/service/env';

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
const httpErrorLogCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: (...args: Parameters<typeof actual.getLogger>) => {
      const realLogger = actual.getLogger(...args);
      if (args[0] === actual.LogCategories.HTTP.ERROR) {
        return new Proxy(realLogger, {
          get(target, prop, receiver) {
            if (prop === 'error') {
              return (...errorArgs: unknown[]) => {
                httpErrorLogCalls.push(errorArgs);
                return target.error(...(errorArgs as Parameters<typeof target.error>));
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      }
      return realLogger;
    }
  };
});

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: async () => ({}),
  authUserPer: async () => ({})
}));
import handler from '@/pages/api/marketplace/[...path]';

const previousMarketplaceUrl = serviceEnv.MARKETPLACE_URL;
const setMarketplaceUrl = (url: string | undefined) => {
  (serviceEnv as { MARKETPLACE_URL?: string }).MARKETPLACE_URL = url;
};
afterEach(() => {
  setMarketplaceUrl(previousMarketplaceUrl);
  vi.unstubAllGlobals();
});

describe('Marketplace config source', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    global.systemInstanceConfig = resolveSystemInstanceConfig({});
    Object.assign(global.systemInstanceConfig.site, {
      marketplaceUrl: 'https://stale.example.com'
    });
    setMarketplaceUrl('https://env.example.com');
    fetchMock.mockReset().mockResolvedValue({ headers: new Headers(), status: 200, body: null });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('forwards requests to the ENV host while ignoring a stale scope value', async () => {
    const response = Object.assign(new PassThrough(), {
      status: vi.fn().mockReturnThis(),
      setHeader: vi.fn()
    });
    response.resume();
    await handler(
      { query: { path: ['api', 'models'] }, headers: {}, method: 'GET' } as any,
      response as any
    );
    expect(fetchMock.mock.calls[0][0].url).toBe('https://env.example.com/api/models');
    expect(response.status).toHaveBeenCalledWith(200);
  });
});

/** 让真实统一入口包装代理，观察 pipe 返回后默认 JSON 是否抢先覆盖上游响应。 */
describe('Marketplace response lifecycle', () => {
  it.each([200, 404, 500])(
    'preserves the JSON body and HTTP %s until its stream finishes',
    async (status) => {
      setMarketplaceUrl('https://marketplace.example.com');
      const body = JSON.stringify({ upstream: true, status });
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
          )
      );
      const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
        handler
      );
      const server = createServer((req, res) => {
        const apiRes = Object.assign(res, {
          status: (value: number) => {
            res.statusCode = value;
            return apiRes;
          },
          json: (value: unknown) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(value));
          }
        }) as NextApiResponse;
        void Promise.resolve(
          wrapped(
            Object.assign(req, {
              query: { path: ['api', 'plugins'] },
              cookies: {},
              env: process.env,
              body: undefined
            }) as NextApiRequest,
            apiRes
          )
        ).catch(() => res.destroy());
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server port');
        const actual = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const client = request(
            { host: '127.0.0.1', port: address.port, path: '/api/marketplace/api/plugins' },
            (response) => {
              const parts: Buffer[] = [];
              response.on('data', (chunk) => parts.push(Buffer.from(chunk)));
              response.on('error', reject);
              response.on('end', () =>
                resolve({ status: response.statusCode!, body: Buffer.concat(parts).toString() })
              );
            }
          );
          client.on('error', reject);
          client.end();
        });
        expect(actual).toEqual({ status, body });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        vi.unstubAllGlobals();
      }
    }
  );

  it('cancels the upstream stream without logging a stream error when the client disconnects', async () => {
    httpErrorLogCalls.length = 0;
    setMarketplaceUrl('https://marketplace.example.com');
    const cancel = vi.fn();
    let upstreamSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      cancel
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input) => {
        if (input instanceof Request) upstreamSignal = input.signal;
        return new Response(body, { status: 200 });
      })
    );

    const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
      handler
    );
    const server = createServer((req, res) => {
      const apiRes = Object.assign(res, {
        status: (value: number) => {
          res.statusCode = value;
          return apiRes;
        },
        json: (value: unknown) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(value));
        }
      }) as NextApiResponse;
      void Promise.resolve(
        wrapped(
          Object.assign(req, {
            query: { path: ['api', 'plugins'] },
            cookies: {},
            env: process.env,
            body: undefined
          }) as NextApiRequest,
          apiRes
        )
      ).catch(() => res.destroy());
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing server port');

      await expect(
        new Promise<void>((_, reject) => {
          const client = request(
            { host: '127.0.0.1', port: address.port, path: '/api/marketplace/api/plugins' },
            (response) => {
              response.once('data', () => response.destroy(new Error('Client disconnected')));
              response.on('error', reject);
              response.on('aborted', () => reject(new Error('Response aborted')));
            }
          );
          client.on('error', reject);
          client.end();
        })
      ).rejects.toThrow();

      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(upstreamSignal?.aborted).toBe(true);
      expect(httpErrorLogCalls).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllGlobals();
    }
  });
});
