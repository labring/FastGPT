import { validateHeaderValue } from 'node:http';
import loadCustomRoutes from 'next/dist/lib/load-custom-routes';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceEnv } from '@fastgpt/service/env';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { getLinkErrorPageUrl, isBrowserDocumentNavigation } from '@/service/common/linkError';
import nextConfig from '../../../next.config';

describe('linkError', () => {
  const originalPublicUrl = getTestInstanceConfig().site.publicUrl;
  const originalBaseUrl = serviceEnv.NEXT_PUBLIC_BASE_URL;

  afterEach(() => {
    getTestInstanceConfig().site.publicUrl = originalPublicUrl;
    Object.assign(serviceEnv, { NEXT_PUBLIC_BASE_URL: originalBaseUrl });
  });

  it('serializes Unicode site.publicUrl and basePath into HTTP-header-safe URLs', () => {
    getTestInstanceConfig().site.publicUrl = 'https://示例.test/站点/';
    Object.assign(serviceEnv, { NEXT_PUBLIC_BASE_URL: '/部署' });

    const url = getLinkErrorPageUrl(true);
    expect(url).toBe('https://xn--fsq092h.test/%E7%AB%99%E7%82%B9/%E9%83%A8%E7%BD%B2/error/link');
    expect(() => validateHeaderValue('Location', url!)).not.toThrow();

    getTestInstanceConfig().site.publicUrl = '';
    expect(getLinkErrorPageUrl(true)).toBeUndefined();
    const rel = getLinkErrorPageUrl(false);
    expect(rel).toBe('/%E9%83%A8%E7%BD%B2/error/link');
    expect(() => validateHeaderValue('Location', rel!)).not.toThrow();
  });

  it('matches only top-level browser HTML GET navigation', () => {
    const html = 'text/html';
    const cases: Array<[string, Record<string, string>, boolean]> = [
      ['GET', { accept: html, 'sec-fetch-dest': 'document' }, true],
      ['GET', { accept: html }, true],
      ['GET', { accept: html, 'sec-fetch-dest': 'iframe' }, false],
      ['GET', { accept: html, 'sec-fetch-dest': 'frame' }, false],
      ['GET', { accept: html, 'sec-fetch-dest': 'image' }, false],
      ['HEAD', { accept: html, 'sec-fetch-dest': 'document' }, false],
      ['GET', { accept: 'application/json', 'sec-fetch-dest': 'document' }, false]
    ];
    for (const [method, headers, expected] of cases) {
      expect(isBrowserDocumentNavigation({ method, headers })).toBe(expected);
    }
  });

  it('applies both X-Frame-Options: DENY and X-Robots-Tag: noindex, nofollow on /error/link', async () => {
    for (const [basePath, paths] of [
      ['', ['/en/error/link', '/zh-CN/error/link', '/en/error/link/']],
      ['/sub', ['/sub/en/error/link', '/sub/zh-CN/error/link']]
    ] as const) {
      const { headers: rules } = await loadCustomRoutes({ ...nextConfig, basePath });
      for (const pathname of paths) {
        const merged = new Map<string, string>();
        for (const rule of rules) {
          if (getPathMatch(rule.source)(pathname)) {
            for (const h of rule.headers) merged.set(h.key, h.value);
          }
        }
        expect(merged.get('X-Frame-Options')).toBe('DENY');
        expect(merged.get('X-Robots-Tag')).toBe('noindex, nofollow');
      }
    }
  });
});
