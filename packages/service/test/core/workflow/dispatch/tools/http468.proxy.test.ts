import {
  createTestWorkflowDispatch,
  createTestVariableContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import net, { type Socket } from 'node:net';
import dns from 'node:dns/promises';
import { httpProxyTestTlsOptions } from '@test/fixtures/http-proxy/tls';
import os from 'node:os';
import { once } from 'node:events';
import { dispatchHttp468Request as dispatchHttp468RequestWithoutContext } from '@fastgpt/service/core/workflow/dispatch/tools/http468';
import {
  ContentTypes,
  NodeInputKeyEnum,
  NodeOutputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { encryptSecretValue } from '@fastgpt/service/common/secret/utils';
import { serviceEnv } from '@fastgpt/service/env';
import {
  axios as workflowAxios,
  createProxyAxios,
  type SafeAxiosRequestConfig
} from '@fastgpt/service/common/api/axios';
import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';
import { formatToolInputSecrets } from '@fastgpt/service/core/app/tool/secretConfig';
import { HttpNode468 } from '@fastgpt/global/core/workflow/template/system/http468';
import { getWorkflowNodeRunParams } from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';

const dispatchHttp468Request = createTestWorkflowDispatch(dispatchHttp468RequestWithoutContext);

const proxyKey = NodeInputKeyEnum.httpProxy;
const proxyEnvKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'npm_config_http_proxy',
  'npm_config_https_proxy',
  'npm_config_proxy',
  'npm_config_no_proxy'
];

describe('HTTP node proxy over real sockets', () => {
  const servers: net.Server[] = [];
  const sockets = new Set<Socket>();
  const tlsOptions = httpProxyTestTlsOptions;
  const savedEnv = Object.fromEntries(proxyEnvKeys.map((key) => [key, process.env[key]]));
  const originalCheckInternalIp = serviceEnv.CHECK_INTERNAL_IP;
  const mutableEnv = serviceEnv as { CHECK_INTERNAL_IP: boolean };
  const host = Object.values(os.networkInterfaces())
    .flat()
    .find((item) => item?.family === 'IPv4' && !item.internal)?.address;

  const listenServer = async (server: net.Server, secure = false) => {
    servers.push(server);
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    server.listen(0, '0.0.0.0');
    await once(server, 'listening');
    const address = server.address();
    if (!host || !address || typeof address === 'string')
      throw new Error('Test needs a non-loopback IPv4 address');
    return `${secure ? 'https' : 'http'}://${host}:${address.port}`;
  };

  const listen = (handler: http.RequestListener, secure = false) =>
    listenServer(
      secure ? https.createServer(tlsOptions, handler) : http.createServer(handler),
      secure
    );

  const props = (url: string, proxy?: unknown) =>
    ({
      runningAppInfo: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' },

      node: { outputs: [] },
      runtimeNodesMap: new Map(),
      histories: [],
      params: {
        [NodeInputKeyEnum.httpReqUrl]: url,
        [NodeInputKeyEnum.httpMethod]: 'GET',
        [NodeInputKeyEnum.httpContentType]: ContentTypes.none,
        [NodeInputKeyEnum.httpTimeout]: 2,
        ...(proxy === undefined ? {} : { [proxyKey]: proxy })
      }
    }) as unknown as Parameters<typeof dispatchHttp468Request>[0];

  beforeEach(() => {
    proxyEnvKeys.forEach((key) => delete process.env[key]);
    mutableEnv.CHECK_INTERNAL_IP = false;
    // 虚拟目标由本地代理响应；地址预检使用稳定的公网 DNS 结果，不依赖外部 DNS。
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    getTestInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate = false;
    mutableEnv.CHECK_INTERNAL_IP = originalCheckInternalIp;
    for (const key of proxyEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    sockets.forEach((socket) => socket.destroy());
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            if (server instanceof http.Server) server.closeAllConnections();
            server.close(() => resolve());
          })
      )
    );
  });

  it('forwards an encrypted node proxy with Basic auth even when NO_PROXY=* and leaves other nodes direct', async () => {
    let targetHits = 0;
    const target = await listen((req, res) => {
      targetHits++;
      expect(req.headers['proxy-authorization']).toBeUndefined();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    const seen: { url?: string; auth?: string }[] = [];
    const proxy = await listen((req, res) => {
      seen.push({ url: req.url, auth: req.headers['proxy-authorization'] });
      const headers = { ...req.headers };
      delete headers['proxy-authorization'];
      const upstream = http.request(req.url!, { method: req.method, headers }, (response) => {
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => {
        res.statusCode = 502;
        res.end();
      });
      req.pipe(upstream);
    });
    const proxyWithAuth = proxy.replace('http://', 'http://user:p%40ss@');
    process.env.NO_PROXY = '*';
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    const savedNode = {
      ...HttpNode468,
      nodeId: 'http',
      inputs: structuredClone(HttpNode468.inputs)
    } as RuntimeNodeItemType;
    savedNode.inputs.find((input) => input.key === proxyKey)!.value = { value: proxyWithAuth };
    formatToolInputSecrets({ flowNodeType: savedNode.flowNodeType, inputs: savedNode.inputs });
    expect(JSON.stringify(savedNode)).not.toContain('p%40ss');
    const reloaded = JSON.parse(JSON.stringify(savedNode));
    const savedParams = getWorkflowNodeRunParams({
      node: reloaded,
      runtimeNodesMap: new Map(),
      variableState: createTestVariableContext()
    });
    const result = await dispatchHttp468Request(props(`${target}/test?q=1`, savedParams[proxyKey]));
    expect(result.data?.[NodeOutputKeyEnum.httpRawResponse]).toEqual({ ok: true });
    expect(seen).toEqual([
      { url: `${target}/test?q=1`, auth: `Basic ${Buffer.from('user:p@ss').toString('base64')}` }
    ]);
    expect(JSON.stringify(result)).not.toContain('p%40ss');
    const direct = await dispatchHttp468Request(props(`${target}/direct`));
    expect(direct.data?.[NodeOutputKeyEnum.httpRawResponse]).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(targetHits).toBe(2);
  });

  it.each([false, true])('tunnels HTTPS through a proxy (proxy TLS: %s)', async (secureProxy) => {
    const target = await listen((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"secure":true}');
    }, true);
    const proxy = await listen((_req, res) => {
      res.statusCode = 500;
      res.end();
    }, secureProxy);
    const proxyServer = servers[servers.length - 1];
    const tunnels: string[] = [];
    proxyServer.on('connect', (req, client, head) => {
      tunnels.push(req.url!);
      const targetUrl = new URL(`https://${req.url}`);
      const upstream = net.connect(Number(targetUrl.port), targetUrl.hostname, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    getTestInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate = true;
    const result = await dispatchHttp468Request(props(`${target}/secure`, { value: proxy }));
    expect(result.data?.[NodeOutputKeyEnum.httpRawResponse]).toEqual({ secure: true });
    expect(tunnels).toEqual([new URL(target).host]);

    getTestInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate = false;
    const strict = await dispatchHttp468Request(props(`${target}/strict`, { value: proxy }));
    expect(strict.error).toBeDefined();
    expect(strict.data).toBeUndefined();
  });

  it('keeps the explicit proxy for redirects and strips target credentials across hosts', async () => {
    const seen: { url?: string; auth?: string; cookie?: string; proxyAuth?: string }[] = [];
    const proxy = await listen((req, res) => {
      seen.push({
        url: req.url,
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
        proxyAuth: req.headers['proxy-authorization']
      });
      if (seen.length === 1) {
        res.writeHead(302, { Location: 'http://second.example.test/final' });
        res.end();
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end('{"redirected":true}');
      }
    });
    const requestProps = props('http://first.example.test/start', {
      value: proxy.replace('http://', 'http://proxy-user:proxy-pass@')
    });
    requestProps.params[NodeInputKeyEnum.httpHeaders] = [
      { key: 'Authorization', type: 'string', value: 'Bearer target-secret' },
      { key: 'Cookie', type: 'string', value: 'session=target-secret' }
    ];
    const result = await dispatchHttp468Request(requestProps);
    expect(result.data?.[NodeOutputKeyEnum.httpRawResponse]).toEqual({ redirected: true });
    expect(seen).toHaveLength(2);
    expect(seen[0].auth).toBe('Bearer target-secret');
    expect(seen[1]).toEqual({
      url: 'http://second.example.test/final',
      auth: undefined,
      cookie: undefined,
      proxyAuth: `Basic ${Buffer.from('proxy-user:proxy-pass').toString('base64')}`
    });
  });

  it.each(['http://127.0.0.1:1234/', 'http://169.254.169.254/latest/meta-data/'])(
    'blocks initial and redirected targets: %s',
    async (blocked) => {
      let hits = 0;
      const proxy = await listen((_req, res) => {
        hits++;
        res.writeHead(302, { Location: blocked });
        res.end();
      });
      const initial = await dispatchHttp468Request(props(blocked, { value: proxy }));
      expect(initial.error).toBeDefined();
      expect(hits).toBe(0);
      const redirect = await dispatchHttp468Request(
        props('http://public.example.test/', { value: proxy })
      );
      expect(redirect.error).toBeDefined();
      expect(hits).toBe(1);
    }
  );

  it.each(['http://localhost:8080', 'http://169.254.169.254:8080'])(
    'rejects forbidden proxy endpoints before sending: %s',
    async (proxy) => {
      const result = await dispatchHttp468Request(
        props('http://public.example.test/', { value: proxy })
      );
      expect(result.error?.[NodeOutputKeyEnum.error]).toContain(PRIVATE_URL_TEXT);
    }
  );

  it('rechecks resolved proxy IPs to reject DNS rebinding', async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34']);
    vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
    const lookup = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    const client = createProxyAxios();
    const requestConfig: SafeAxiosRequestConfig = {
      __safeAxios: { proxyUrl: 'http://proxy.example.test:8080' }
    };
    await expect(client.get('http://public.example.test', requestConfig)).rejects.toThrow(
      PRIVATE_URL_TEXT
    );
    expect(lookup).toHaveBeenCalledWith('proxy.example.test', { all: true, verbatim: true });
  });

  it.each([
    'socks5://user:private@proxy.example.com:1080',
    'http://user:private@proxy.example.com/path',
    'not a URL',
    { invalid: 'private' }
  ])('rejects invalid proxy configuration without echoing credentials: %j', async (value) => {
    const result = await dispatchHttp468Request(
      props('http://public.example.test/', typeof value === 'string' ? { value } : value)
    );
    expect(result.error?.[NodeOutputKeyEnum.error]).toContain('HTTP proxy must be');
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('preserves HTTP error status and response without exposing proxy agent configuration', async () => {
    const proxy = await listen((_req, res) => {
      res.writeHead(407, { 'Content-Type': 'application/json' });
      res.end('{"detail":"authentication required"}');
    });
    const result = await dispatchHttp468Request(
      props('http://public.example.test/', {
        value: proxy.replace('http://', 'http://user:private@')
      })
    );
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]).toMatchObject({
      status: 407,
      data: { detail: 'authentication required' }
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result.rawError)).not.toContain('__safeAxios');
  });

  it('does not fall back to a direct request when the configured proxy is unavailable', async () => {
    let targetHits = 0;
    const target = await listen((_req, res) => {
      targetHits++;
      res.end('direct');
    });
    const proxy = await listen((_req, res) => res.end());
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const result = await dispatchHttp468Request(props(target, { value: proxy }));
    expect(result.error).toBeDefined();
    expect(targetHits).toBe(0);
  });

  it('retains request timeouts with an explicit proxy', async () => {
    const proxy = await listen((_req, _res) => {});
    const requestProps = props('http://public.example.test/', encryptSecretValue({ value: proxy }));
    requestProps.params[NodeInputKeyEnum.httpTimeout] = 0.05;
    const result = await dispatchHttp468Request(requestProps);
    expect(result.error?.[NodeOutputKeyEnum.httpRawError]).toMatchObject({ code: 'ECONNABORTED' });
  });

  it.each([false, true])(
    'closes the proxy connection after a stalled CONNECT times out (proxy TLS: %s)',
    async (secureProxy) => {
      const proxy = await listen((_req, _res) => {}, secureProxy);
      const proxyServer = servers[servers.length - 1];
      let openConnections = 0;
      let receivedConnect = false;
      proxyServer.on('connect', (_req, client) => {
        receivedConnect = true;
        openConnections++;
        client.on('close', () => openConnections--);
        // HTTP CONNECT socket 允许半关闭；只有收到客户端 FIN 后才结束服务端写侧。
        client.on('end', () => client.end());
        client.resume();
      });
      getTestInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate = true;
      const requestProps = props('https://public.example.test/', { value: proxy });
      requestProps.params[NodeInputKeyEnum.httpTimeout] = 0.15;
      const result = await dispatchHttp468Request(requestProps);
      expect(receivedConnect).toBe(true);
      expect(result.error?.[NodeOutputKeyEnum.httpRawError]).toMatchObject({
        code: 'ECONNABORTED'
      });
      // 必须在测试清理主动销毁 socket 之前观察到远端连接释放。
      await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
    }
  );

  it.each([false, true])(
    'closes a pending CONNECT when the caller cancels (proxy TLS: %s)',
    async (secureProxy) => {
      let notifyConnect = () => {};
      const connected = new Promise<void>((resolve) => {
        notifyConnect = resolve;
      });
      let openConnections = 0;
      const proxy = await listen((_req, _res) => {}, secureProxy);
      const proxyServer = servers[servers.length - 1];
      proxyServer.on('connect', (_req, client) => {
        openConnections++;
        client.on('close', () => openConnections--);
        client.on('end', () => client.end());
        client.resume();
        notifyConnect();
      });
      const controller = new AbortController();
      const requestConfig: SafeAxiosRequestConfig = {
        timeout: 5000,
        signal: controller.signal,
        __safeAxios: { proxyUrl: proxy, rejectUnauthorized: false }
      };
      const request = createProxyAxios()
        .get('https://public.example.test/', requestConfig)
        .catch((error: unknown) => error);
      await connected;
      controller.abort();
      expect(await request).toMatchObject({ code: 'ERR_CANCELED' });
      await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
    }
  );

  it.each([false, true])(
    'closes a pending node proxy CONNECT when the workflow stops (proxy TLS: %s)',
    async (secureProxy) => {
      let notifyConnect = () => {};
      const connected = new Promise<void>((resolve) => {
        notifyConnect = resolve;
      });
      let openConnections = 0;
      const proxy = await listen((_req, _res) => {}, secureProxy);
      const proxyServer = servers[servers.length - 1];
      proxyServer.on('connect', (_req, client) => {
        openConnections++;
        client.on('close', () => openConnections--);
        client.on('end', () => client.end());
        client.resume();
        notifyConnect();
      });
      getTestInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate = true;
      const controller = new AbortController();
      let stopped = false;
      const request = dispatchHttp468Request({
        ...props('https://public.example.test/', { value: proxy }),
        stopSignal: controller.signal
      }).then((result) => {
        stopped = true;
        return result;
      });
      await connected;
      controller.abort();

      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 700, interval: 20 });
      expect(await request).toEqual({});
      // 节点及时停止，并在测试清理前释放代理侧尚未完成的连接。
      await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
    }
  );

  it.each([
    { targetProtocol: 'http', cancel: false },
    { targetProtocol: 'https', cancel: false },
    { targetProtocol: 'http', cancel: true },
    { targetProtocol: 'https', cancel: true }
  ])(
    'closes a stalled proxy TLS handshake ($targetProtocol target, cancellation: $cancel)',
    async ({ targetProtocol, cancel }) => {
      let notifyData = () => {};
      const receivedData = new Promise<void>((resolve) => {
        notifyData = resolve;
      });
      let receivedTls = false;
      let openConnections = 0;
      const server = net.createServer((socket) => {
        openConnections++;
        socket.on('data', () => {
          receivedTls = true;
          notifyData();
        });
        socket.on('end', () => socket.end());
        socket.on('close', () => openConnections--);
      });
      const proxy = await listenServer(server, true);
      const controller = new AbortController();
      const requestConfig: SafeAxiosRequestConfig = {
        timeout: cancel ? 5000 : 150,
        signal: controller.signal,
        __safeAxios: { proxyUrl: proxy, rejectUnauthorized: false }
      };
      const request = createProxyAxios()
        .get(`${targetProtocol}://public.example.test/`, requestConfig)
        .catch((error: unknown) => error);
      await receivedData;
      if (cancel) controller.abort();
      expect(await request).toMatchObject({ code: cancel ? 'ERR_CANCELED' : 'ECONNABORTED' });
      expect(receivedTls).toBe(true);
      await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
    }
  );

  it.each([200, 502])(
    'keeps streamed proxy response bodies alive until consumption finishes (status: %s)',
    async (status) => {
      let finishBody = () => {};
      let openConnections = 0;
      const proxy = await listen((req, res) => {
        openConnections++;
        req.socket.on('close', () => openConnections--);
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.write('first-');
        finishBody = () => res.end('last');
      });
      const requestConfig: SafeAxiosRequestConfig = {
        responseType: 'stream',
        __safeAxios: { proxyUrl: proxy }
      };
      const response = await createProxyAxios()
        .get('http://public.example.test/', requestConfig)
        .catch((error) => error.response);
      expect(response.status).toBe(status);
      expect(openConnections).toBe(1);
      const body = (async () => {
        let content = '';
        for await (const chunk of response.data) content += chunk.toString();
        return content;
      })();
      finishBody();
      expect(await body).toBe('first-last');
      await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
    }
  );

  it('closes a streaming proxy response when its caller cancels', async () => {
    let openConnections = 0;
    const proxy = await listen((req, res) => {
      openConnections++;
      req.socket.on('close', () => openConnections--);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('unfinished body');
    });
    const controller = new AbortController();
    const requestConfig: SafeAxiosRequestConfig = {
      responseType: 'stream',
      signal: controller.signal,
      __safeAxios: { proxyUrl: proxy }
    };
    const response = await createProxyAxios().get('http://public.example.test/', requestConfig);
    const streamError = once(response.data, 'error');
    controller.abort();
    expect(await streamError).toEqual([expect.objectContaining({ code: 'ERR_CANCELED' })]);
    await vi.waitFor(() => expect(openConnections).toBe(0), { timeout: 700, interval: 20 });
  });

  it('closes a discarded streaming redirect before consuming the next response', async () => {
    let discardedClosed = false;
    let requests = 0;
    const proxy = await listen((req, res) => {
      requests++;
      if (req.url?.endsWith('/start')) {
        req.socket.on('close', () => {
          discardedClosed = true;
        });
        res.writeHead(302, { Location: 'http://public.example.test/final' });
        res.write('unfinished redirect body');
      } else {
        res.end('final body');
      }
    });
    const requestConfig: SafeAxiosRequestConfig = {
      timeout: 1000,
      responseType: 'stream',
      __safeAxios: { proxyUrl: proxy }
    };
    const response = await createProxyAxios().get(
      'http://public.example.test/start',
      requestConfig
    );
    let body = '';
    for await (const chunk of response.data) body += chunk.toString();
    expect(body).toBe('final body');
    expect(requests).toBe(2);
    await vi.waitFor(() => expect(discardedClosed).toBe(true), { timeout: 700, interval: 20 });
  });

  it('preserves POST method and JSON bytes through a 307 proxy redirect', async () => {
    const seen: { url?: string; method?: string; body: string }[] = [];
    const proxy = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
        if (seen.length === 1) {
          res.writeHead(307, { Location: 'http://public.example.test/final' });
          res.end();
        } else {
          res.setHeader('Content-Type', 'application/json');
          res.end('{"ok":true}');
        }
      });
    });
    const requestProps = props('http://public.example.test/start', { value: proxy });
    requestProps.params[NodeInputKeyEnum.httpMethod] = 'POST';
    requestProps.params[NodeInputKeyEnum.httpContentType] = ContentTypes.json;
    requestProps.params[NodeInputKeyEnum.httpJsonBody] = '{"value":"中文"}';
    const result = await dispatchHttp468Request(requestProps);
    expect(result.data?.[NodeOutputKeyEnum.httpRawResponse]).toEqual({ ok: true });
    expect(seen).toEqual([
      { url: 'http://public.example.test/start', method: 'POST', body: '{"value":"中文"}' },
      { url: 'http://public.example.test/final', method: 'POST', body: '{"value":"中文"}' }
    ]);
  });

  it('keeps a custom proxy authorization header out of the HTTPS target tunnel', async () => {
    const proxyAuth: (string | undefined)[] = [];
    let targetAuth: string | undefined;
    const target = await listen((req, res) => {
      targetAuth = req.headers['proxy-authorization'];
      if (req.url === '/start') res.writeHead(302, { Location: '/final' });
      res.end(req.url === '/start' ? '' : 'ok');
    }, true);
    const proxy = await listen((_req, res) => res.end());
    servers[servers.length - 1].on('connect', (req, client, head) => {
      proxyAuth.push(req.headers['proxy-authorization']);
      const targetUrl = new URL(`https://${req.url}`);
      const upstream = net.connect(Number(targetUrl.port), targetUrl.hostname, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    const requestConfig: SafeAxiosRequestConfig = {
      headers: { 'Proxy-Authorization': 'Basic custom-proxy-token' },
      __safeAxios: { proxyUrl: proxy, rejectUnauthorized: false }
    };
    const response = await createProxyAxios().get(`${target}/start`, requestConfig);
    expect(response.data).toBe('ok');
    expect(proxyAuth).toEqual(['Basic custom-proxy-token', 'Basic custom-proxy-token']);
    expect(targetAuth).toBeUndefined();
  });

  it('retains local resource failures as system errors while sanitizing the node result', async () => {
    const adapter = workflowAxios.defaults.adapter;
    try {
      workflowAxios.defaults.adapter = async () => {
        throw Object.assign(new Error('user:private@proxy.example.com'), {
          code: 'ECONNRESET',
          cause: { code: 'EMFILE', password: 'private' }
        });
      };
      const result = await dispatchHttp468Request(
        props('http://public.example.test/', {
          value: `http://user:private@${host}:8080`
        })
      );
      expect(isServerConfigError(result.rawError)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private');
      expect(result.error).toBeDefined();
    } finally {
      workflowAxios.defaults.adapter = adapter;
    }
  });

  it('uses TLS to an HTTPS proxy for an HTTP target', async () => {
    const seen: string[] = [];
    const proxy = await listen((req, res) => {
      seen.push(req.url!);
      res.end('TLS proxy');
    }, true);
    // 只在此测试中信任自签名代理证书；生产默认仍校验证书。
    const requestConfig: SafeAxiosRequestConfig = {
      __safeAxios: { proxyUrl: proxy, rejectUnauthorized: false }
    };
    const response = await createProxyAxios().get('http://public.example.test/', requestConfig);
    expect(response.data).toBe('TLS proxy');
    expect(seen).toEqual(['http://public.example.test/']);
  });

  it.each([undefined, { value: '' }])(
    'retains environment proxy behavior when the node proxy is empty: %j',
    async (value) => {
      let hits = 0;
      const proxy = await listen((_req, res) => {
        hits++;
        res.end('environment proxy');
      });
      process.env.HTTP_PROXY = proxy;
      const result = await dispatchHttp468Request(props('http://public.example.test/', value));
      expect(result.data?.[NodeOutputKeyEnum.httpRawResponse]).toBe('environment proxy');
      expect(hits).toBe(1);
    }
  );
});
