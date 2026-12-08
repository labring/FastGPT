import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import http from 'node:http';
import https from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

import { serverRequestBaseUrl } from '@fastgpt/service/common/api/serverRequest';
import {
  buildSelfAliasLoopbackUrl,
  declareS3DownloadRouteHost,
  getInternalLoopbackHeaders,
  getLoopbackRequestConfig,
  INTERNAL_LOOPBACK_HEADER,
  isInternalLoopbackRequest,
  isS3DownloadRouteHost,
  toSafeLoopbackError
} from '@fastgpt/service/common/s3/accessLink/loopback';

const aliasToken = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;

afterEach(() => {
  getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
  delete global.fastgptHostsS3DownloadRoute;
});

describe('download route ownership', () => {
  it('stays off until the hosting process declares it', () => {
    delete global.fastgptHostsS3DownloadRoute;
    expect(isS3DownloadRouteHost()).toBe(false);

    declareS3DownloadRouteHost();
    expect(isS3DownloadRouteHost()).toBe(true);
  });
});

describe('buildSelfAliasLoopbackUrl', () => {
  it('pins relative self-issued alias urls to the local download route', () => {
    expect(buildSelfAliasLoopbackUrl(`/api/system/file/d/${aliasToken}`)).toBe(
      `${serverRequestBaseUrl}/api/system/file/d/${aliasToken}`
    );
  });

  it('pins absolute alias urls to the local route instead of the public domain', () => {
    getTestInstanceConfig().site.publicUrl = 'https://testdev.fastgpt.cn';
    const loopbackUrl = buildSelfAliasLoopbackUrl(
      `https://testdev.fastgpt.cn/api/system/file/d/${aliasToken}`
    );
    expect(loopbackUrl).toBe(`${serverRequestBaseUrl}/api/system/file/d/${aliasToken}`);
    expect(loopbackUrl).not.toContain('testdev.fastgpt.cn');
  });

  it('leaves external urls and same-origin non-alias paths to the safe axios path', () => {
    expect(buildSelfAliasLoopbackUrl('https://example.com/api/system/file/d/whatever')).toBe(
      undefined
    );
    getTestInstanceConfig().site.publicUrl = 'https://testdev.fastgpt.cn';
    expect(buildSelfAliasLoopbackUrl('https://testdev.fastgpt.cn/metrics')).toBe(undefined);
    expect(buildSelfAliasLoopbackUrl('https://testdev.fastgpt.cn/api/other/x')).toBe(undefined);
  });

  it('applies NEXT_PUBLIC_BASE_URL as the loopback path prefix', async () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', '/fastgpt');
    vi.resetModules();
    try {
      const [{ buildSelfAliasLoopbackUrl: buildWithPrefix }, { serverRequestBaseUrl: localBase }] =
        await Promise.all([
          import('@fastgpt/service/common/s3/accessLink/loopback'),
          import('@fastgpt/service/common/api/serverRequest')
        ]);
      // 配置 basePath 后，本实例签发的相对短链同样带前缀
      expect(buildWithPrefix(`/fastgpt/api/system/file/d/${aliasToken}`)).toBe(
        `${localBase}/fastgpt/api/system/file/d/${aliasToken}`
      );
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('internal loopback credential', () => {
  it('accepts only the header issued by this process', () => {
    const { [INTERNAL_LOOPBACK_HEADER]: token } = getInternalLoopbackHeaders();
    expect(isInternalLoopbackRequest({ [INTERNAL_LOOPBACK_HEADER]: token })).toBe(true);
    expect(isInternalLoopbackRequest({})).toBe(false);
    expect(isInternalLoopbackRequest({ [INTERNAL_LOOPBACK_HEADER]: 'forged-token' })).toBe(false);
    // 同长度伪造 token 必须走到 timingSafeEqual 后仍被拒绝
    const forgedSameLength = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    expect(forgedSameLength).toHaveLength(token.length);
    expect(isInternalLoopbackRequest({ [INTERNAL_LOOPBACK_HEADER]: forgedSameLength })).toBe(false);
    expect(isInternalLoopbackRequest({ [INTERNAL_LOOPBACK_HEADER]: [token] })).toBe(false);
  });
});

describe('toSafeLoopbackError', () => {
  it('replaces transport errors with a summary that carries no request config', () => {
    const internalToken = 'placeholder-internal-token';
    const sanitized = toSafeLoopbackError({
      isAxiosError: true,
      message: 'maxContentLength size of 10485760 exceeded',
      code: 'ERR_BAD_RESPONSE',
      config: { headers: { [INTERNAL_LOOPBACK_HEADER]: internalToken } }
    });

    expect(sanitized).toBeInstanceOf(Error);
    const message = (sanitized as Error).message;
    expect(message).toContain('ERR_BAD_RESPONSE');
    expect(JSON.stringify(message)).not.toContain(internalToken);
  });

  it('keeps locally produced business errors untouched', () => {
    const timeoutError = new Error('Image download timed out after 10000ms');
    expect(toSafeLoopbackError(timeoutError)).toBe(timeoutError);
  });
});

describe('getLoopbackRequestConfig', () => {
  it('forces a direct connection so environment proxies cannot intercept loopback', () => {
    const config = getLoopbackRequestConfig();
    expect(config.proxy).toBe(false);
    expect(config.maxRedirects).toBe(0);
    expect(config.httpAgent).toBeInstanceOf(http.Agent);
    expect(config.httpsAgent).toBeInstanceOf(https.Agent);
  });

  it('reaches the local server even when a dead environment proxy is configured', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const prevProxy = process.env.HTTP_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    // 不可达代理 + 清空 NO_PROXY：默认实例若走环境代理会直接失败
    process.env.HTTP_PROXY = 'http://127.0.0.1:9';
    delete process.env.NO_PROXY;
    try {
      const { axiosWithoutSSRF } = await import('@fastgpt/service/common/api/axios');
      const response = await axiosWithoutSSRF.get(`http://127.0.0.1:${port}/ping`, {
        ...getLoopbackRequestConfig(),
        responseType: 'text'
      });
      expect(response.data).toBe('ok');
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
