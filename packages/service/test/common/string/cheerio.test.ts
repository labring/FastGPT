import { ServerConfigError } from '@fastgpt/global/common/error/utils';
import { axios } from '@fastgpt/service/common/api/axios';
import { getLogger } from '@fastgpt/service/common/logger';
import * as cheerio from 'cheerio';
import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cheerioToHtml, urlsFetch } from '@fastgpt/service/common/string/cheerio';
import * as stringUtils from '@fastgpt/service/common/string/utils';
import * as systemUtils from '@fastgpt/service/common/system/utils';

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
  afterEach(() => vi.restoreAllMocks());

  it('logs a sanitized warning when an HTTP 200 page converts to empty markdown', async () => {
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
      usedSelector: 'body'
    });
    const serialized = JSON.stringify(warnSpy.mock.calls);
    expect(serialized).not.toContain('pass-secret');
    expect(serialized).not.toContain('query-secret');
  });

  it('logs sanitized diagnostics on Axios fetch failure and returns empty content', async () => {
    const logger = getLogger();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    const url = 'https://example.com/private?token=query-secret';
    const config = {
      url,
      headers: new AxiosHeaders({ Authorization: 'Bearer header-secret' })
    };
    const error = new AxiosError(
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
    vi.spyOn(axios, 'get').mockRejectedValue(error);

    const result = await urlsFetch({ urlList: [url] });

    expect(result).toEqual([{ url, title: '', content: '', selector: '' }]);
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
  });

  it('rethrows ServerConfigError instead of downgrading proxy misconfiguration to empty content', async () => {
    vi.spyOn(systemUtils, 'isInternalAddress').mockResolvedValue(false);
    const proxyError = new ServerConfigError('Invalid outbound proxy URL configuration');
    vi.spyOn(axios, 'get').mockRejectedValue(proxyError);

    await expect(urlsFetch({ urlList: ['https://example.com/doc'] })).rejects.toBe(proxyError);
  });
});
