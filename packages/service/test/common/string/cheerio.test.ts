import {
  isServerConfigError,
  ServerConfigError,
  UserConfigError
} from '@fastgpt/global/common/error/utils';
import { DatasetSourceReadTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { axios } from '@fastgpt/service/common/api/axios';
import { getLogger } from '@fastgpt/service/common/logger';
import { cheerioToHtml, urlsFetch } from '@fastgpt/service/common/string/cheerio';
import * as stringUtils from '@fastgpt/service/common/string/utils';
import * as systemUtils from '@fastgpt/service/common/system/utils';
import { readDatasetSourceRawText } from '@fastgpt/service/core/dataset/read';
import { WorkerTaskQueueTimeoutError } from '@fastgpt/service/worker/utils';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { AxiosError, AxiosHeaders } from 'axios';
import * as cheerio from 'cheerio';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const listenServer = <T extends http.Server | https.Server>(server: T): Promise<T> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const listenHttpServer = (handler: http.RequestListener): Promise<http.Server> =>
  listenServer(http.createServer(handler));

const closeServer = (server: http.Server | https.Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

const getServerPort = (server: http.Server | https.Server): number => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP server address');
  }
  return address.port;
};

const toHtml = (body: string, fetchUrl = 'https://example.com/docs/guide/index.html') =>
  cheerioToHtml({ fetchUrl, $: cheerio.load(`<html><body>${body}</body></html>`) }).html;

describe('cheerioToHtml', () => {
  it('清理脚本和图标后删除空链接，保留图片链接、嵌套标签和多选区顺序', () => {
    const $ = cheerio.load(
      '<h1>说明</h1><a href="/other">选区外</a>' +
        '<section><a href="empty"> <!--注释--><i>图标</i><script>x</script><style>y</style></a>' +
        '<a href="image"><img src="/logo.png"></a></section>' +
        '<section><a href="#part"><span></span></a><audio src="sound.mp3"></audio></section>'
    );
    const result = cheerioToHtml({
      $,
      selector: 'section',
      fetchUrl: 'https://example.com/docs/start'
    });

    expect(result).toEqual({
      title: '说明',
      usedSelector: 'section',
      html:
        '<a href="https://example.com/docs/image"><img src="https://example.com/logo.png"></a>\n' +
        '<a href="#part"><span></span></a><audio src="https://example.com/docs/sound.mp3"></audio>'
    });
    expect($('body > a').attr('href')).toBe('/other');
  });

  it('should resolve root-relative and protocol-relative links against the page', () => {
    const html = toHtml('<a href="/about">About</a><img src="//cdn.example.com/logo.png">');

    expect(html).toContain('href="https://example.com/about"');
    expect(html).toContain('src="https://cdn.example.com/logo.png"');
  });

  it('should resolve path-relative links and media against the page url', () => {
    const html = toHtml(
      '<a href="install.html">Install</a><a href="../api/index.html">API</a><img src="./images/arch.png"><video src="media/demo.mp4"></video>'
    );

    expect(html).toContain('href="https://example.com/docs/guide/install.html"');
    expect(html).toContain('href="https://example.com/docs/api/index.html"');
    expect(html).toContain('src="https://example.com/docs/guide/images/arch.png"');
    expect(html).toContain('src="https://example.com/docs/guide/media/demo.mp4"');
  });

  it('should leave absolute urls, other schemes and in-page anchors unchanged', () => {
    const html = toHtml(
      '<a href="https://other.com/a">A</a><a href="mailto:me@example.com">Mail</a><a href="#top">Top</a><img src="data:image/png;base64,AAAA">'
    );

    expect(html).toContain('href="https://other.com/a"');
    expect(html).toContain('href="mailto:me@example.com"');
    expect(html).toContain('href="#top"');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
  });
});

describe('urlsFetch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const clearProxyEnvs = () => {
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy'
    ]) {
      vi.stubEnv(key, '');
    }
  };

  it('logs a sanitized warning with hasCustomSelector=false when default selector yields empty markdown', async () => {
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: '<html><body><script>boot()</script><style>.x{}</style></body></html>'
    });
    vi.spyOn(stringUtils, 'htmlToMarkdown').mockResolvedValue('');

    const url = 'https://user:pass-secret@example.com/app/shell?token=query-secret#frag';
    const result = await urlsFetch({ urlList: [url], selector: 'body' });

    expect(result).toEqual([{ url, title: url, content: '', selector: 'body' }]);
    expect(warnSpy).toHaveBeenCalledWith('Fetched url content is empty after markdown conversion', {
      url: 'https://example.com/app/shell',
      status: 200,
      htmlLength: 0,
      hasCustomSelector: false
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('pass-secret');
    expect(serialized).not.toContain('query-secret');
    expect(serialized).not.toContain('usedSelector');
  });

  it('omits custom selector text from warn logs when a custom attribute selector matches no content', async () => {
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: '<html><body><p>Hello world</p></body></html>'
    });
    vi.spyOn(stringUtils, 'htmlToMarkdown').mockResolvedValue('');

    const customSelector = 'a[href*="token=selector-secret-123"]';
    const url = 'https://example.com/docs/page';
    const result = await urlsFetch({ urlList: [url], selector: customSelector });

    expect(result).toEqual([{ url, title: url, content: '', selector: customSelector }]);
    expect(warnSpy).toHaveBeenCalledWith('Fetched url content is empty after markdown conversion', {
      url,
      status: 200,
      htmlLength: 0,
      hasCustomSelector: true
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('selector-secret-123');
    expect(serialized).not.toContain('a[href');
  });

  it('omits invalid custom selector text from warn logs and returns empty content', async () => {
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: '<html><body><p>Hello</p></body></html>'
    });

    const invalidSelector = 'a[href*="token=invalid-selector-secret"';
    const url = 'https://example.com/docs/invalid-selector';
    const result = await urlsFetch({ urlList: [url], selector: invalidSelector });

    expect(result).toEqual([{ url, title: '', content: '', selector: '' }]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to parse fetched HTML content',
      expect.objectContaining({
        url,
        status: 200,
        hasCustomSelector: true
      })
    );
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('invalid-selector-secret');
    expect(serialized).not.toContain('a[href');
  });

  it('logs sanitized diagnostics on external HTTP 404 and target timeout, returning empty content', async () => {
    clearProxyEnvs();
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    const url = 'https://example.com/private?token=query-secret';
    const config = {
      url,
      headers: new AxiosHeaders({ Authorization: 'Bearer header-secret' })
    };
    const notFoundError = new AxiosError(
      'Request failed with status code 404',
      'ERR_BAD_REQUEST',
      config,
      undefined,
      {
        status: 404,
        statusText: 'Not Found',
        headers: {},
        config,
        data: 'body-secret'
      }
    );
    vi.spyOn(axios, 'get').mockRejectedValueOnce(notFoundError);

    const notFoundResult = await urlsFetch({ urlList: [url] });

    expect(notFoundResult).toEqual([{ url, title: '', content: '', selector: '' }]);
    expect(warnSpy).toHaveBeenCalledWith('Failed to fetch url content', {
      url: 'https://example.com/private',
      error: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_REQUEST',
        status: 404
      }
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('query-secret');
    expect(serialized).not.toContain('header-secret');
    expect(serialized).not.toContain('body-secret');

    const timeoutError = new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', config);
    vi.spyOn(axios, 'get').mockRejectedValueOnce(timeoutError);
    expect(await urlsFetch({ urlList: [url] })).toEqual([
      { url, title: '', content: '', selector: '' }
    ]);
  });

  it('rethrows ServerConfigError instead of downgrading proxy misconfiguration to empty content', async () => {
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    const proxyError = new ServerConfigError('Invalid outbound proxy URL configuration');
    vi.spyOn(axios, 'get').mockRejectedValue(proxyError);

    await expect(urlsFetch({ urlList: ['https://example.com/doc'] })).rejects.toBe(proxyError);
  });

  it('distinguishes instance proxy 407 (HTTP 500 + error log) from direct target 404/407 (HTTP 400 + no error log) through real axios and jsonRes', async () => {
    clearProxyEnvs();
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const errorLogSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
      '@fastgpt/service/common/response'
    );

    const server = await listenHttpServer((req, res) => {
      if (req.url === '/not-found') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(407, {
        'Content-Type': 'text/plain',
        'Proxy-Authenticate': 'Basic realm="corp-proxy-secret"'
      });
      res.end('proxy auth required');
    });
    server.on('connect', (_req, socket) => {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    });

    const port = getServerPort(server);
    const runThroughReaderAndJsonRes = async (sourceId: string) => {
      errorLogSpy.mockClear();
      const caught = await readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.link,
        sourceId,
        datasetId: 'dataset-a'
      }).catch((err: unknown) => err);
      const { res } = createNextHttpContext();
      jsonRes(res, {
        code: 500,
        error: caught,
        url: '/api/core/dataset/collection/sync'
      });
      return { caught, statusCode: res.statusCode, errorLogCalls: errorLogSpy.mock.calls.length };
    };

    try {
      // 1. 直连目标返回 404 → 外部失败 → UserConfigError / HTTP 400 / 无 error 日志。
      const direct404 = await runThroughReaderAndJsonRes(`http://127.0.0.1:${port}/not-found`);
      expect(direct404.caught).toBeInstanceOf(UserConfigError);
      expect(direct404.statusCode).toBe(400);
      expect(direct404.errorLogCalls).toBe(0);

      // 2. 直连目标自身返回 407（未配置代理）→ 外部失败 → UserConfigError / HTTP 400 / 无 error 日志。
      const direct407 = await runThroughReaderAndJsonRes(`http://127.0.0.1:${port}/direct-407`);
      expect(direct407.caught).toBeInstanceOf(UserConfigError);
      expect(direct407.statusCode).toBe(400);
      expect(direct407.errorLogCalls).toBe(0);

      // 3. 经实例 HTTP 转发代理返回 407 → 脱敏 ServerConfigError / HTTP 500 / 记录 error 告警且不泄露代理凭据。
      vi.stubEnv('HTTP_PROXY', `http://proxy-user:proxy-pass-secret@127.0.0.1:${port}`);
      const httpProxy407 = await runThroughReaderAndJsonRes(
        'http://proxied.example.test/doc?token=url-query-secret'
      );
      expect(isServerConfigError(httpProxy407.caught)).toBe(true);
      expect(httpProxy407.statusCode).toBe(500);
      expect(httpProxy407.errorLogCalls).toBe(1);
      const serializedHttpProxy = JSON.stringify([httpProxy407.caught, errorLogSpy.mock.calls]);
      expect(serializedHttpProxy).not.toContain('proxy-pass-secret');
      expect(serializedHttpProxy).not.toContain('url-query-secret');
      expect(serializedHttpProxy).not.toContain('corp-proxy-secret');

      // 4. 经实例 HTTPS CONNECT 代理返回 407 → 脱敏 ServerConfigError / HTTP 500 / 记录 error 告警。
      vi.stubEnv('HTTPS_PROXY', `http://proxy-user:https-proxy-secret@127.0.0.1:${port}`);
      const httpsProxy407 = await runThroughReaderAndJsonRes(
        'https://proxied.example.test/secure-doc?token=https-query-secret'
      );
      expect(isServerConfigError(httpsProxy407.caught)).toBe(true);
      expect(httpsProxy407.statusCode).toBe(500);
      expect(httpsProxy407.errorLogCalls).toBe(1);
      const serializedHttpsProxy = JSON.stringify([httpsProxy407.caught, errorLogSpy.mock.calls]);
      expect(serializedHttpsProxy).not.toContain('https-proxy-secret');
      expect(serializedHttpsProxy).not.toContain('https-query-secret');

      // 5. NO_PROXY 命中时走直连，即使环境变量含 HTTP_PROXY，直连目标返回 407 仍按外部失败返回 400。
      vi.stubEnv('NO_PROXY', '127.0.0.1');
      const noProxy407 = await runThroughReaderAndJsonRes(`http://127.0.0.1:${port}/bypass-407`);
      expect(noProxy407.caught).toBeInstanceOf(UserConfigError);
      expect(noProxy407.statusCode).toBe(400);
      expect(noProxy407.errorLogCalls).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  it('treats untrusted self-signed cert on HTTPS proxy as HTTP 500 + error alert while keeping direct and tunneled target cert failures as HTTP 400', async () => {
    clearProxyEnvs();
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const errorLogSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
      '@fastgpt/service/common/response'
    );

    const cert = readFileSync(
      new URL('../api/fixtures/connect-test-cert.pem.txt', import.meta.url)
    );
    const key = readFileSync(new URL('../api/fixtures/connect-test-key.pem.txt', import.meta.url));

    let httpsRequestsReceived = 0;
    let httpsConnectsReceived = 0;
    const selfSignedServer = await listenServer(
      https.createServer({ cert, key }, (_req, res) => {
        httpsRequestsReceived += 1;
        res.end('<html><body>should-not-trust</body></html>');
      })
    );
    selfSignedServer.on('connect', (_req, socket) => {
      httpsConnectsReceived += 1;
      socket.destroy();
    });

    const selfSignedPort = getServerPort(selfSignedServer);
    const tunnelSockets = new Set<Duplex>();
    let tunnelConnectCount = 0;
    const httpConnectProxy = await listenHttpServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    httpConnectProxy.on('connect', (_req, clientSocket, head) => {
      tunnelConnectCount += 1;
      tunnelSockets.add(clientSocket);
      const upstream = net.connect(selfSignedPort, '127.0.0.1', () => {
        tunnelSockets.add(upstream);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('close', () => {
        tunnelSockets.delete(clientSocket);
        tunnelSockets.delete(upstream);
        upstream.destroy();
      });
    });

    const runThroughReaderAndJsonRes = async (sourceId: string) => {
      errorLogSpy.mockClear();
      const caught = await readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.link,
        sourceId,
        datasetId: 'dataset-a'
      }).catch((err: unknown) => err);
      const { res } = createNextHttpContext();
      jsonRes(res, {
        code: 500,
        error: caught,
        url: '/api/core/dataset/collection/sync'
      });
      return { caught, statusCode: res.statusCode, errorLogCalls: errorLogSpy.mock.calls.length };
    };

    try {
      // 1. 同一自签证书作为 HTTPS 代理请求明文 HTTP 目标（PinnedHttpProxyAgent）：目标 0 请求，返回 500 + 系统告警，不泄露代理凭据。
      vi.stubEnv('HTTP_PROXY', `https://proxy-user:proxy-tls-secret@127.0.0.1:${selfSignedPort}`);
      const httpViaUntrustedHttpsProxy = await runThroughReaderAndJsonRes(
        'http://target.example.test/plain?token=plain-query-secret'
      );
      expect(isServerConfigError(httpViaUntrustedHttpsProxy.caught)).toBe(true);
      expect(httpViaUntrustedHttpsProxy.caught).toMatchObject({
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT'
      });
      expect(httpViaUntrustedHttpsProxy.statusCode).toBe(500);
      expect(httpViaUntrustedHttpsProxy.errorLogCalls).toBe(1);
      expect(httpsRequestsReceived).toBe(0);
      const serializedPlainProxy = JSON.stringify([
        httpViaUntrustedHttpsProxy.caught,
        errorLogSpy.mock.calls
      ]);
      expect(serializedPlainProxy).not.toContain('proxy-tls-secret');
      expect(serializedPlainProxy).not.toContain('plain-query-secret');

      // 2. 同一自签证书作为 HTTPS 代理请求 HTTPS 目标（TwoLayerHttpsProxyAgent）：代理 0 CONNECT，返回 500 + 系统告警。
      vi.stubEnv('HTTPS_PROXY', `https://proxy-user:https-tls-secret@127.0.0.1:${selfSignedPort}`);
      const httpsViaUntrustedHttpsProxy = await runThroughReaderAndJsonRes(
        'https://target.example.test/secure?token=secure-query-secret'
      );
      expect(isServerConfigError(httpsViaUntrustedHttpsProxy.caught)).toBe(true);
      expect(httpsViaUntrustedHttpsProxy.caught).toMatchObject({
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT'
      });
      expect(httpsViaUntrustedHttpsProxy.statusCode).toBe(500);
      expect(httpsViaUntrustedHttpsProxy.errorLogCalls).toBe(1);
      expect(httpsConnectsReceived).toBe(0);
      const serializedHttpsProxy = JSON.stringify([
        httpsViaUntrustedHttpsProxy.caught,
        errorLogSpy.mock.calls
      ]);
      expect(serializedHttpsProxy).not.toContain('https-tls-secret');
      expect(serializedHttpsProxy).not.toContain('secure-query-secret');

      // 3. 同一自签证书用于直连 HTTPS 目标（保持证书校验开启）：归类为外部目标错误，返回 400 且无系统告警。
      clearProxyEnvs();
      const directSelfSignedTarget = await runThroughReaderAndJsonRes(
        `https://127.0.0.1:${selfSignedPort}/direct-target`
      );
      expect(directSelfSignedTarget.caught).toBeInstanceOf(UserConfigError);
      expect(directSelfSignedTarget.statusCode).toBe(400);
      expect(directSelfSignedTarget.errorLogCalls).toBe(0);

      // 4. 同一自签证书用于经 HTTP CONNECT 隧道访问的 HTTPS 目标（保持证书校验开启）：归类为外部目标错误，返回 400 且无系统告警。
      vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${getServerPort(httpConnectProxy)}`);
      const tunneledSelfSignedTarget = await runThroughReaderAndJsonRes(
        `https://tunneled.example.test:${selfSignedPort}/tunneled-target`
      );
      expect(tunnelConnectCount).toBe(1);
      expect(tunneledSelfSignedTarget.caught).toBeInstanceOf(UserConfigError);
      expect(tunneledSelfSignedTarget.statusCode).toBe(400);
      expect(tunneledSelfSignedTarget.errorLogCalls).toBe(0);
    } finally {
      for (const socket of tunnelSockets) socket.destroy();
      await Promise.all([closeServer(httpConnectProxy), closeServer(selfSignedServer)]);
    }
  });

  it('maps malformed target URLs and invalid redirect Locations to HTTP 400 without error alerts while preserving proxy config errors as HTTP 500', async () => {
    clearProxyEnvs();
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const errorLogSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
      '@fastgpt/service/common/response'
    );

    const redirectServer = await listenHttpServer((_req, res) => {
      res.writeHead(302, { Location: 'http://example.test:badport/doc?token=redirect-secret' });
      res.end();
    });

    const runThroughReaderAndJsonRes = async (sourceId: string) => {
      errorLogSpy.mockClear();
      const caught = await readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.link,
        sourceId,
        datasetId: 'dataset-a'
      }).catch((err: unknown) => err);
      const { res } = createNextHttpContext();
      jsonRes(res, {
        code: 500,
        error: caught,
        url: '/api/core/dataset/file/getPreviewChunks'
      });
      return { caught, statusCode: res.statusCode, errorLogCalls: errorLogSpy.mock.calls.length };
    };

    try {
      // 1. 畸形初始目标 URL（即使环境里配置了代理也不再重解析被拒地址）：返回 400 且无系统告警。
      vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:8080');
      const malformedTarget = await runThroughReaderAndJsonRes('http://[bad/doc');
      expect(malformedTarget.caught).toBeInstanceOf(UserConfigError);
      expect(malformedTarget.statusCode).toBe(400);
      expect(malformedTarget.errorLogCalls).toBe(0);

      // 2. 有效链接返回 302 且 Location 端口非法：返回 400 且无系统告警。
      clearProxyEnvs();
      const invalidRedirect = await runThroughReaderAndJsonRes(
        `http://127.0.0.1:${getServerPort(redirectServer)}/start`
      );
      expect(invalidRedirect.caught).toBeInstanceOf(UserConfigError);
      expect(invalidRedirect.statusCode).toBe(400);
      expect(invalidRedirect.errorLogCalls).toBe(0);

      // 3. 真正的实例代理配置非法（有效目标 URL + 非法 HTTP_PROXY）：仍保留脱敏 ServerConfigError / HTTP 500 + 系统告警。
      vi.stubEnv('HTTP_PROXY', 'http://proxy-user:bad-proxy-secret@bad host:8080');
      const invalidProxyConfig = await runThroughReaderAndJsonRes('http://valid.example.test/doc');
      expect(isServerConfigError(invalidProxyConfig.caught)).toBe(true);
      expect(invalidProxyConfig.statusCode).toBe(500);
      expect(invalidProxyConfig.errorLogCalls).toBe(1);
      const serializedInvalidProxy = JSON.stringify([
        invalidProxyConfig.caught,
        errorLogSpy.mock.calls
      ]);
      expect(serializedInvalidProxy).not.toContain('bad-proxy-secret');
    } finally {
      await closeServer(redirectServer);
    }
  });

  it.each([
    {
      label: 'direct EMFILE error',
      createError: () => Object.assign(new Error('connect EMFILE'), { code: 'EMFILE' })
    },
    {
      label: 'EMFILE wrapped in AxiosError cause',
      createError: () => {
        const config = {
          url: 'https://example.com/doc?token=emfile-query-secret',
          headers: new AxiosHeaders({ Authorization: 'Bearer emfile-header-secret' })
        };
        const err = new AxiosError('Network Error', 'ERR_NETWORK', config);
        err.cause = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        return err;
      }
    },
    {
      label: 'EMFILE wrapped in TypeError fetch failed cause',
      createError: () =>
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' })
        })
    }
  ])(
    'preserves sanitized local system error for $label instead of returning empty content',
    async ({ createError }) => {
      clearProxyEnvs();
      vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
      vi.spyOn(axios, 'get').mockRejectedValue(createError());

      const caught = await urlsFetch({
        urlList: ['https://example.com/doc?token=emfile-query-secret']
      }).catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(UserConfigError);
      expect(caught).toMatchObject({ code: 'EMFILE' });
      const serialized = JSON.stringify(caught);
      expect(serialized).not.toContain('emfile-query-secret');
      expect(serialized).not.toContain('emfile-header-secret');
    }
  );

  it('does not downgrade generic fetch failed without external error code to empty content', async () => {
    clearProxyEnvs();
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(axios, 'get').mockRejectedValue(new TypeError('fetch failed'));

    await expect(urlsFetch({ urlList: ['https://example.com/doc'] })).rejects.toBeInstanceOf(Error);
  });

  it('propagates HTML conversion pool WorkerTaskQueueTimeoutError as HTTP 500 system error', async () => {
    clearProxyEnvs();
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    vi.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: '<html><body><p>Valid HTML</p></body></html>'
    });
    const queueTimeout = new WorkerTaskQueueTimeoutError(60_000);
    vi.spyOn(stringUtils, 'htmlToMarkdown').mockRejectedValue(queueTimeout);

    const errorLogSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
      '@fastgpt/service/common/response'
    );

    const caught = await readDatasetSourceRawText({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      type: DatasetSourceReadTypeEnum.link,
      sourceId: 'https://example.com/valid',
      datasetId: 'dataset-a'
    }).catch((err: unknown) => err);

    expect(caught).toBe(queueTimeout);
    const { res } = createNextHttpContext();
    jsonRes(res, {
      code: 500,
      error: caught,
      url: '/api/core/dataset/collection/sync'
    });
    expect(res.statusCode).toBe(500);
    expect(errorLogSpy).toHaveBeenCalledTimes(1);
  });
});
