import dnsCallback from 'node:dns';
import dns from 'dns/promises';
import http from 'http';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHTTPTool } from '@fastgpt/service/core/app/http';
import { PRIVATE_URL_TEXT } from '@fastgpt/service/common/system/utils';

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'npm_config_http_proxy',
  'NPM_CONFIG_HTTP_PROXY',
  'npm_config_https_proxy',
  'NPM_CONFIG_HTTPS_PROXY',
  'npm_config_proxy',
  'NPM_CONFIG_PROXY',
  'npm_config_no_proxy',
  'NPM_CONFIG_NO_PROXY'
] as const;

const originalProxyEnv = PROXY_ENV_KEYS.reduce(
  (acc, key) => {
    acc[key] = process.env[key];
    return acc;
  },
  {} as Record<(typeof PROXY_ENV_KEYS)[number], string | undefined>
);

const clearProxyEnv = () => {
  for (const key of PROXY_ENV_KEYS) {
    delete process.env[key];
  }
};

const listenLoopback = (handler: http.RequestListener) =>
  new Promise<http.Server>((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const closeServer = (server: http.Server) =>
  new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

describe('runHTTPTool real safe-axios SSRF protection', () => {
  const originalCheckInternalIp = getTestInstanceConfig().security.checkInternalIp;

  afterEach(() => {
    getTestInstanceConfig().security.checkInternalIp = originalCheckInternalIp;
    vi.restoreAllMocks();
    for (const key of PROXY_ENV_KEYS) {
      const value = originalProxyEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it.each([
    { label: 'empty baseUrl with full URL in toolPath', baseUrl: '', useFullToolPath: true },
    { label: 'non-empty baseUrl with relative toolPath', baseUrl: 'set', useFullToolPath: false }
  ])('blocks DNS rebinding through real safe axios when $label', async ({ useFullToolPath }) => {
    clearProxyEnv();
    getTestInstanceConfig().security.checkInternalIp = false;

    // 首轮预检返回公网地址以模拟通过 runHTTPTool 预检，建连阶段重绑定回 loopback。
    // 同时 stub node:dns 回调版 lookup，确保即便绕过 safe axios 的 pinning 也会真实打向本地桩服务。
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['8.8.8.8']);
    vi.spyOn(dns, 'resolve6').mockRejectedValue(new Error('No AAAA records'));
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '127.0.0.1', family: 4 }] as any
    );
    vi.spyOn(dnsCallback, 'lookup').mockImplementation(((
      _hostname: string,
      optionsOrCallback: unknown,
      maybeCallback?: (...args: unknown[]) => void
    ) => {
      const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback || {};
      const callback =
        typeof optionsOrCallback === 'function'
          ? (optionsOrCallback as (...args: unknown[]) => void)
          : maybeCallback;
      if (!callback) return;
      if ((options as { all?: boolean }).all) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
        return;
      }
      callback(null, '127.0.0.1', 4);
    }) as typeof dnsCallback.lookup);

    let receivedRequests = 0;
    const metadataServer = await listenLoopback((_req, res) => {
      receivedRequests += 1;
      res.end('FAKE-METADATA-SECRET');
    });
    const address = metadataServer.address();
    if (!address || typeof address === 'string') {
      await closeServer(metadataServer);
      throw new Error('Expected TCP server address');
    }

    try {
      const result = await runHTTPTool({
        baseUrl: useFullToolPath ? '' : `http://rebind.example.test:${address.port}`,
        toolPath: useFullToolPath
          ? `http://rebind.example.test:${address.port}/latest/api/token`
          : '/latest/api/token',
        method: 'PUT',
        params: {},
        customHeaders: {
          'X-aws-ec2-metadata-token-ttl-seconds': '60'
        }
      });

      expect(result.errorMsg).toBe(PRIVATE_URL_TEXT);
      expect(result.data).toBeUndefined();
      expect(receivedRequests).toBe(0);
    } finally {
      await closeServer(metadataServer);
    }
  });
});
