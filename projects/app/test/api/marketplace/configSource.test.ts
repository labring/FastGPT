import { trackProxyCloseListeners } from '../../utils/proxyResponse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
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
const versionMocks = vi.hoisted(() => ({
  getPluginServerVersion: vi.fn<() => Promise<string | undefined>>()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/version', () => versionMocks);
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
    versionMocks.getPluginServerVersion.mockReset().mockResolvedValue('1.4.0');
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

  const invokeProxy = async ({
    path,
    headers
  }: {
    path: string[];
    headers: Record<string, string>;
  }): Promise<{ request: Request; headers: Headers }> => {
    const callIndex = fetchMock.mock.calls.length;
    const server = createServer((req, res) => {
      const { apiReq, apiRes } = adaptNextApiPair(req, res);
      apiReq.query = { path };
      void handler(apiReq, apiRes);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Missing server port');
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const req = request(
          { host: '127.0.0.1', port: address.port, path: '/', method: 'GET', headers },
          (res) => {
            res.resume();
            res.on('end', resolve);
          }
        );
        req.on('error', reject);
        req.end();
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const forwarded: unknown = fetchMock.mock.calls[callIndex]?.[0];
    if (!(forwarded instanceof Request)) {
      throw new Error('Expected proxy to forward a Request instance');
    }
    return { request: forwarded, headers: forwarded.headers };
  };

  it('strips spoofed x-fastgpt-plugin-version header and injects server version for non-admin routes', async () => {
    versionMocks.getPluginServerVersion.mockResolvedValue('1.4.0-beta1');

    const { headers } = await invokeProxy({
      path: ['api', 'tool', 'list'],
      headers: { 'x-fastgpt-plugin-version': '9.9.9' }
    });

    expect(headers.get('x-fastgpt-plugin-version')).toBe('1.4.0-beta1');
  });

  it('omits x-fastgpt-plugin-version when plugin server version is unavailable or for admin paths', async () => {
    versionMocks.getPluginServerVersion.mockResolvedValue(undefined);

    const unavailableResult = await invokeProxy({
      path: ['api', 'tool', 'list'],
      headers: { 'x-fastgpt-plugin-version': '9.9.9' }
    });
    expect(unavailableResult.headers.get('x-fastgpt-plugin-version')).toBeNull();

    versionMocks.getPluginServerVersion.mockResolvedValue('1.4.0');

    const adminResult = await invokeProxy({
      path: ['api', 'admin', 'plugins'],
      headers: { 'x-fastgpt-plugin-version': '9.9.9' }
    });
    expect(adminResult.headers.get('x-fastgpt-plugin-version')).toBeNull();
  });
});

/** 将真实 Node HTTP 请求/响应补齐完整 NextApi 契约，交由编译器校验而非强转。 */
const adaptNextApiPair = (
  req: IncomingMessage,
  res: ServerResponse
): { apiReq: NextApiRequest; apiRes: NextApiResponse } => {
  const apiReq: NextApiRequest = Object.assign(req, {
    query: { path: ['api', 'plugins'] },
    cookies: {},
    env: {},
    body: undefined
  });

  function redirect(targetUrl: string): NextApiResponse;
  function redirect(status: number, targetUrl: string): NextApiResponse;
  function redirect(): NextApiResponse {
    return apiRes;
  }

  const apiRes: NextApiResponse = Object.assign(res, {
    send: (body: unknown) => {
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    },
    json: (value: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    },
    status: (value: number) => {
      res.statusCode = value;
      return apiRes;
    },
    redirect,
    setDraftMode: () => apiRes,
    setPreviewData: () => apiRes,
    clearPreviewData: () => apiRes,
    revalidate: async () => undefined
  });

  return { apiReq, apiRes };
};

/** 让真实统一入口包装代理，观察 pipe 返回后默认 JSON 是否抢先覆盖上游响应。 */
describe('Marketplace response lifecycle', () => {
  const startMarketplaceServer = async () => {
    const wrapped = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n })(
      handler
    );
    const server = createServer((req, res) => {
      const { apiReq, apiRes } = adaptNextApiPair(req, res);
      void Promise.resolve(wrapped(apiReq, apiRes)).catch(() => res.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server port');
    return {
      port: address.port,
      server,
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };
  };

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
      const { port, close, server } = await startMarketplaceServer();
      const checkCloseListeners = trackProxyCloseListeners(server);
      try {
        const actual = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const client = request(
            { host: '127.0.0.1', port, path: '/api/marketplace/api/plugins' },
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
        checkCloseListeners();
      } finally {
        await close();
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

    const { port, close } = await startMarketplaceServer();

    try {
      await expect(
        new Promise<void>((_, reject) => {
          const client = request(
            { host: '127.0.0.1', port, path: '/api/marketplace/api/plugins' },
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
      await close();
      vi.unstubAllGlobals();
    }
  });
});
