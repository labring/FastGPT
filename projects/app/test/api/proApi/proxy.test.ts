import { trackProxyCloseListeners } from '../../utils/proxyResponse';
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { releaseCompressionStream } from 'next/dist/server/lib/release-compression-stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseContentDispositionFilename } from '@fastgpt/global/common/file/tools';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';

// 这里需要真实的响应管线；全局 API/JSON mock 会隐藏代理被追加 JSON 的回归。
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
const proConfig = vi.hoisted(() => ({
  FastGPTProUrl: 'https://admin.example.com/api'
}));
vi.mock('@fastgpt/service/common/system/constants', () => proConfig);

import handler from '@/pages/api/proApi/[...path]';

// Next 内置的 compression 未提供类型声明，使用与 Next 路由相同的默认配置。
const compression: () => (req: IncomingMessage, res: ServerResponse, next: () => void) => void =
  createRequire(import.meta.url)('next/dist/compiled/compression');

describe('proApi response forwarding', () => {
  let server: Server;
  let port: number;
  const fetchUpstream = vi.fn<typeof fetch>();
  const jsonResponses: unknown[] = [];
  const handlerErrors: unknown[] = [];

  /** 使用真实 HTTP 流，仅补齐 Next 的 status/json 方法以观察最终线上形态的回包。 */
  const sendRequest = ({
    method = 'POST',
    headers = {},
    path = '/api/proApi/support/user/account/login/wx/callback?nonce=nonce',
    onChunk
  }: {
    method?: string;
    headers?: Record<string, string>;
    path?: string;
    onChunk?: (response: IncomingMessage, chunk: Buffer) => void;
  } = {}) =>
    new Promise<{
      status: number;
      body: string;
      contentType?: string;
      contentDisposition?: string;
      contentSecurityPolicy?: string | string[];
      location?: string;
      cacheControl?: string;
    }>((resolve, reject) => {
      const client = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            onChunk?.(response, chunk);
          });
          response.on('error', reject);
          response.on('aborted', () => reject(new Error('Response aborted')));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString(),
              contentType: response.headers['content-type'],
              contentDisposition: response.headers['content-disposition'],
              contentSecurityPolicy: response.headers['content-security-policy'],
              location: response.headers.location,
              cacheControl: response.headers['cache-control']
            })
          );
        }
      );
      client.on('error', reject);
      client.end(method === 'GET' || method === 'HEAD' ? undefined : '<xml />');
    });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '', 'http://localhost');
      const apiRequest = Object.assign(req, {
        query: {
          path: url.pathname.slice('/api/proApi/'.length).split('/'),
          ...Object.fromEntries(url.searchParams)
        },
        cookies: {},
        env: process.env,
        body: undefined
      }) as NextApiRequest;
      const apiResponse: NextApiResponse = Object.assign(res, {
        status: (status: number): NextApiResponse => {
          res.statusCode = status;
          return apiResponse;
        },
        json: (data: unknown) => {
          jsonResponses.push(data);
          const body = JSON.stringify(data);
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Length', Buffer.byteLength(body));
          res.end(body);
        }
      }) as NextApiResponse;
      // 记录异常而不是让测试服务器悬挂，测试会检查管线没有重复写响应。
      void Promise.resolve(handler(apiRequest, apiResponse)).catch((error) => {
        handlerErrors.push(error);
        res.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    port = address.port;
  });

  beforeEach(() => {
    fetchUpstream.mockReset();
    jsonResponses.length = 0;
    handlerErrors.length = 0;
    httpErrorLogCalls.length = 0;
    vi.stubGlobal('fetch', fetchUpstream);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  });

  it('rejects model deprecation requests without forwarding on a community deployment', async ({
    onTestFinished
  }) => {
    const originalUrl = proConfig.FastGPTProUrl;
    onTestFinished(() => {
      proConfig.FastGPTProUrl = originalUrl;
    });
    proConfig.FastGPTProUrl = '';
    for (const action of ['create', 'list', 'failures', 'retry', 'recover', 'terminate']) {
      const response = await sendRequest({
        path: `/api/proApi/admin/system/inform/modelDeprecation/${action}`
      });
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({
        statusText: SystemErrEnum.commercialFeature,
        errorType: 'UserError'
      });
    }
    const other = await sendRequest({ path: '/api/proApi/admin/system/inform/sendSystemInform' });
    expect(other.status).toBe(500);
    expect(other.body).toContain('未配置商业版链接');
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('forwards deprecation history to a configured Pro service', async () => {
    fetchUpstream.mockResolvedValueOnce(Response.json({ code: 200, data: { list: [] } }));
    const path = '/admin/system/inform/modelDeprecation/list?lang=en';
    const response = await sendRequest({ path: `/api/proApi${path}` });
    expect(response.status).toBe(200);
    expect(fetchUpstream.mock.calls[0]?.[0]).toHaveProperty(
      'url',
      `${proConfig.FastGPTProUrl}${path}`
    );
  });

  it('allows a native ticket GET through CSRF and preserves attachment or pre-stream JSON', async () => {
    const request = {
      path: '/api/proApi/support/user/team/audit/export?ticket=one-use',
      method: 'GET',
      headers: { Cookie: 'fastgpt_access_token=token' }
    };
    fetchUpstream.mockResolvedValueOnce(
      new Response('xlsx-bytes', {
        headers: {
          'Content-Disposition': 'attachment; filename="logs.xlsx"',
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        }
      })
    );
    expect(await sendRequest(request)).toMatchObject({
      status: 200,
      body: 'xlsx-bytes',
      contentDisposition: 'attachment; filename="logs.xlsx"'
    });
    fetchUpstream.mockResolvedValueOnce(Response.json({ code: 410 }, { status: 410 }));
    expect(await sendRequest(request)).toMatchObject({
      status: 410,
      contentType: 'application/json',
      body: '{"code":410}'
    });
    expect(jsonResponses).toEqual([]);
  });
  it('preserves a WeChat success acknowledgement without Content-Type', async () => {
    fetchUpstream.mockResolvedValue(new Response(new TextEncoder().encode('success')));

    const response = await sendRequest();

    expect(response.status).toBe(200);
    expect(response.body).toBe('success');
    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('preserves the storage origin for Pro file redirects', async () => {
    const storageUrl = 'https://files.example.com/logo.png';
    fetchUpstream.mockResolvedValue(
      new Response(null, { status: 301, headers: { Location: storageUrl } })
    );

    const response = await sendRequest({
      method: 'GET',
      path: '/api/proApi/system/img/avatar/logo.png'
    });

    expect(fetchUpstream.mock.calls[0]?.[0]).toHaveProperty('redirect', 'manual');
    expect(response).toMatchObject({ status: 301, location: storageUrl, body: '' });
  });

  it('forces attachment for active files proxied through proApi on same-origin and allows inline on independent fileDomain', async () => {
    const config = getTestInstanceConfig();
    const originalPublicUrl = config.site.publicUrl;
    const originalFileDomain = config.storage.fileDomain;

    try {
      config.site.publicUrl = 'https://app.example.com';
      config.storage.fileDomain = 'https://files.example.com';

      fetchUpstream.mockResolvedValueOnce(
        new Response('<svg><script>1</script></svg>', {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml',
            'Content-Disposition': 'inline; filename="chart.svg"',
            'Cache-Control': 'public, max-age=31536000'
          }
        })
      );
      const sameOrigin = await sendRequest({
        method: 'GET',
        path: '/api/proApi/system/img/avatar/chart.svg',
        headers: { host: 'app.example.com' }
      });
      expect(sameOrigin.contentDisposition).toMatch(/^attachment;/);
      expect(sameOrigin.contentSecurityPolicy).toContain('sandbox allow-scripts');
      expect(sameOrigin.cacheControl).toBe('private, no-store');

      fetchUpstream.mockResolvedValueOnce(
        new Response('<html><body>ok</body></html>', {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition':
              'inline; filename="report.html"; filename*=UTF-8\'\'%E4%B8%AD%E6%96%87%20report.html'
          }
        })
      );
      const independentOrigin = await sendRequest({
        method: 'GET',
        path: '/api/proApi/system/file/download/token',
        headers: { host: 'files.example.com' }
      });
      expect(independentOrigin.contentDisposition).toMatch(/^inline;/);
      expect(parseContentDispositionFilename(independentOrigin.contentDisposition)).toBe(
        '中文 report.html'
      );
      expect(independentOrigin.contentSecurityPolicy).toContain('sandbox allow-scripts');
    } finally {
      config.site.publicUrl = originalPublicUrl;
      config.storage.fileDomain = originalFileDomain;
    }
  });

  it.each(['GET', 'HEAD'])(
    'enforces active-file headers on /api/proApi/common/file/read/* for %s while keeping non-active attachments unchanged',
    async (method) => {
      const config = getTestInstanceConfig();
      const originalPublicUrl = config.site.publicUrl;
      const originalFileDomain = config.storage.fileDomain;

      try {
        config.site.publicUrl = 'https://app.example.com';
        config.storage.fileDomain = 'https://files.example.com';

        fetchUpstream.mockResolvedValueOnce(
          new Response(method === 'HEAD' ? null : '<script>1</script>', {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Disposition': 'inline; filename="misleading.txt"',
              'Cache-Control': 'public, max-age=31536000'
            }
          })
        );
        const sameOriginDisguised = await sendRequest({
          method,
          path: '/api/proApi/common/file/read/misleading.txt?token=t',
          headers: { host: 'app.example.com' }
        });
        expect(sameOriginDisguised.contentDisposition).toMatch(/^attachment;/);
        expect(sameOriginDisguised.contentSecurityPolicy).toContain('sandbox allow-scripts');
        expect(sameOriginDisguised.cacheControl).toBe('private, no-store');

        fetchUpstream.mockResolvedValueOnce(
          new Response(method === 'HEAD' ? null : '<html><body>ok</body></html>', {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Disposition': 'attachment; filename="report.html"',
              'Cache-Control': 'public, max-age=31536000'
            }
          })
        );
        const sameOriginHtml = await sendRequest({
          method,
          path: '/api/proApi/common/file/read/report.html?token=t',
          headers: { host: 'app.example.com' }
        });
        expect(sameOriginHtml.contentDisposition).toMatch(/^attachment;/);
        expect(sameOriginHtml.contentSecurityPolicy).toContain('sandbox allow-scripts');
        expect(sameOriginHtml.cacheControl).toBe('private, no-store');

        fetchUpstream.mockResolvedValueOnce(
          new Response(method === 'HEAD' ? null : '<html><body>ok</body></html>', {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Disposition': 'attachment; filename="report.html"',
              'Cache-Control': 'public, max-age=31536000'
            }
          })
        );
        const fileDomainHtml = await sendRequest({
          method,
          path: '/api/proApi/common/file/read/report.html?token=t',
          headers: { host: 'files.example.com' }
        });
        expect(fileDomainHtml.contentDisposition).toMatch(/^inline;/);
        expect(fileDomainHtml.contentSecurityPolicy).toContain('sandbox allow-scripts');
        expect(fileDomainHtml.cacheControl).toBe('private, no-store');

        fetchUpstream.mockResolvedValueOnce(
          new Response(method === 'HEAD' ? null : 'zip-data', {
            status: 200,
            headers: {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="archive.zip"',
              'Cache-Control': 'public, max-age=31536000'
            }
          })
        );
        const nonActiveZip = await sendRequest({
          method,
          path: '/api/proApi/common/file/read/archive.zip?token=t',
          headers: { host: 'files.example.com' }
        });
        expect(nonActiveZip.contentDisposition).toMatch(/^attachment;/);
        expect(nonActiveZip.contentSecurityPolicy).toBeUndefined();
        expect(nonActiveZip.cacheControl).toBe('public, max-age=31536000');

        fetchUpstream.mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { Location: 'https://files.example.com/a' } })
        );
        const redirectRes = await sendRequest({
          method,
          path: '/api/proApi/common/file/read/notes.txt?token=t',
          headers: { host: 'app.example.com' }
        });
        expect(redirectRes.status).toBe(302);
        expect(redirectRes.location).toBe('https://files.example.com/a');

        for (const decodedFilename of ['report 1.html', '中文 1.html']) {
          const encodedFilename = encodeURIComponent(decodedFilename);
          fetchUpstream.mockResolvedValueOnce(
            new Response(method === 'HEAD' ? null : '<html><body>ok</body></html>', {
              status: 200,
              headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Disposition': `attachment; filename="${encodedFilename}"`,
                'Cache-Control': 'public, max-age=31536000'
              }
            })
          );
          const legacyEncodedRes = await sendRequest({
            method,
            path: `/api/proApi/common/file/read/${encodedFilename}?token=t`,
            headers: { host: 'app.example.com' }
          });
          expect(legacyEncodedRes.contentDisposition).not.toContain('%25');
          expect(parseContentDispositionFilename(legacyEncodedRes.contentDisposition)).toBe(
            decodedFilename
          );
        }
      } finally {
        config.site.publicUrl = originalPublicUrl;
        config.storage.fileDomain = originalFileDomain;
      }
    }
  );

  it('waits for every delayed chunk before completing the response', async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('suc'));
        await released;
        controller.enqueue(new TextEncoder().encode('cess'));
        controller.close();
      }
    });
    fetchUpstream.mockResolvedValue(new Response(body));

    const checkCloseListeners = trackProxyCloseListeners(server);
    const response = await sendRequest({ onChunk: release });
    checkCloseListeners();

    expect(response.body).toBe('success');
    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('waits for gzip drain before forwarding more data to a slow client', async () => {
    const chunk = Buffer.from(randomBytes(96 * 1024).toString('base64'));
    const count = 16;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
        if (++sent === count) controller.close();
      }
    });
    fetchUpstream.mockResolvedValue(
      new Response(body, { headers: { 'Content-Type': 'text/plain' } })
    );

    let blocked = false;
    let pauses = 0;
    let prematureWrites = 0;
    server.prependOnceListener('request', (req, res) => {
      compression()(req, res, () => {});
      res.once('close', () => {
        if (!res.writableFinished) releaseCompressionStream(res);
      });
      const write = res.write.bind(res);
      res.on('drain', () => {
        blocked = false;
      });
      res.write = (data: Uint8Array) => {
        if (blocked) prematureWrites++;
        const ready = write(data);
        blocked = !ready;
        if (blocked) pauses++;
        return ready;
      };
    });
    const checkCloseListeners = trackProxyCloseListeners(server);
    const received: Buffer[] = [];
    const response = await sendRequest({
      headers: { 'accept-encoding': 'gzip' },
      onChunk(res, data) {
        received.push(data);
        res.pause();
        setImmediate(() => res.resume());
      }
    });

    expect(response.status).toBe(200);
    expect(pauses).toBeGreaterThan(0);
    expect(prematureWrites).toBe(0);
    expect(
      gunzipSync(Buffer.concat(received)).equals(Buffer.concat(Array(count).fill(chunk)))
    ).toBe(true);
    checkCloseListeners();
  });

  it.each(['GET', 'HEAD'])('preserves an empty %s response and upstream status', async (method) => {
    fetchUpstream.mockResolvedValue(new Response(null, { status: 204 }));

    const response = await sendRequest({ method });

    expect(response.status).toBe(204);
    expect(response.body).toBe('');
    expect(jsonResponses).toEqual([]);
  });

  it('forwards upstream JSON, status, query and headers without changing its envelope', async () => {
    let upstreamRequest: Request | undefined;
    fetchUpstream.mockImplementation(async (input) => {
      if (!(input instanceof Request)) throw new Error('Expected a Request');
      upstreamRequest = input;
      expect(await input.text()).toBe('<xml />');
      return new Response('{"error":"denied"}', {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const response = await sendRequest({
      headers: {
        rootkey: 'root-secret',
        'x-fastgpt-pro-token': 'pro-secret',
        'Content-Type': 'application/xml'
      }
    });

    expect(response.status).toBe(403);
    expect(response.body).toBe('{"error":"denied"}');
    expect(upstreamRequest?.url).toBe(
      'https://admin.example.com/api/support/user/account/login/wx/callback?nonce=nonce'
    );
    expect(upstreamRequest?.headers.get('rootkey')).toBeNull();
    expect(upstreamRequest?.headers.get('x-fastgpt-pro-token')).toBeNull();
    expect(upstreamRequest?.headers.get('host')).toBeNull();
    expect(upstreamRequest?.headers.get('content-type')).toBe('application/xml');
    expect(jsonResponses).toEqual([]);
  });

  it('returns one JSON error when upstream fails before response streaming starts', async () => {
    fetchUpstream.mockRejectedValue(new Error('Upstream unavailable'));

    const response = await sendRequest();

    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toMatchObject({ code: 500, message: 'Upstream unavailable' });
    expect(jsonResponses).toHaveLength(1);
    expect(handlerErrors).toEqual([]);
  });

  it('does not append JSON when the upstream stream fails before its first byte', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('Upstream stream failed'));
      }
    });
    fetchUpstream.mockResolvedValue(new Response(body));

    await expect(sendRequest()).rejects.toThrow();

    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('closes a partial response without adding JSON when its stream fails', async () => {
    let fail: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
        fail = () => controller.error(new Error('Upstream interrupted'));
      }
    });
    fetchUpstream.mockResolvedValue(
      new Response(body, { headers: { 'Content-Type': 'text/plain' } })
    );

    await expect(sendRequest({ onChunk: fail })).rejects.toThrow('Response aborted');

    await vi.waitFor(() =>
      expect(httpErrorLogCalls).toContainEqual([
        'API response stream failed',
        expect.objectContaining({ error: expect.any(Error) })
      ])
    );
    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('cancels the upstream stream without logging a stream error when the client disconnects', async () => {
    const cancel = vi.fn();
    let upstreamSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      cancel
    });
    fetchUpstream.mockImplementation(async (input) => {
      if (input instanceof Request) upstreamSignal = input.signal;
      return new Response(body);
    });

    await expect(
      sendRequest({ onChunk: (response) => response.destroy(new Error('Client disconnected')) })
    ).rejects.toThrow();

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(upstreamSignal?.aborted).toBe(true);
    expect(httpErrorLogCalls).toEqual([]);
    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('aborts the upstream fetch without logging an error when the client disconnects before headers', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let notifyUpstreamStarted: () => void = () => {};
    const upstreamStarted = new Promise<void>((resolve) => {
      notifyUpstreamStarted = resolve;
    });

    fetchUpstream.mockImplementation((input) => {
      if (!(input instanceof Request)) throw new Error('Expected a Request');
      upstreamSignal = input.signal;
      notifyUpstreamStarted();
      return new Promise<Response>((_, reject) => {
        input.signal.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    const client = request({
      host: '127.0.0.1',
      port,
      path: '/api/proApi/support/user/account/inform/countUnread',
      method: 'GET'
    });
    client.on('error', () => undefined);
    client.end();

    await upstreamStarted;
    client.destroy();

    await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true));
    expect(httpErrorLogCalls).toEqual([]);
    expect(jsonResponses).toEqual([]);
    expect(handlerErrors).toEqual([]);
  });

  it('does not replace the raw response when middleware has already ended it', async () => {
    // 已有登录 Cookie 但缺少 Web 标记时，保留 NextAPI 的 CSRF 拦截。
    const response = await sendRequest({
      method: 'GET',
      headers: { Cookie: 'fastgpt_access_token=token' }
    });

    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toMatchObject({ statusText: 'csrf_invalid' });
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(jsonResponses).toHaveLength(1);
  });

  it.each([
    [
      '/api/proApi/support/user/account/loginout',
      '/api/proApi/support/user/account/session/logout'
    ],
    [
      '/api/proApi/support/user/account/login/code',
      '/api/proApi/support/user/account/session/login/code'
    ],
    [
      '/api/proApi/support/user/account/login/verification/config',
      '/api/proApi/support/user/account/session/login/verification/config'
    ]
  ])(
    'returns 410 Gone migration guidance for deprecated Pro account route %s without forwarding',
    async (deprecatedPath, replacement) => {
      const response = await sendRequest({
        path: deprecatedPath,
        method: 'POST'
      });

      expect(response.status).toBe(410);
      expect(response.cacheControl).toBe('no-store');
      expect(JSON.parse(response.body)).toMatchObject({
        code: 410,
        statusText: 'api_deprecated',
        data: { replacement }
      });
      expect(JSON.parse(response.body).message).toContain(replacement);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  );
});
