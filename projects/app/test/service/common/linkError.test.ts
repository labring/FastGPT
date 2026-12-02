import { validateHeaderValue } from 'node:http';
import { JSDOM } from 'jsdom';
import loadCustomRoutes from 'next/dist/lib/load-custom-routes';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceEnv } from '@fastgpt/service/env';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { getLinkErrorPageUrl, isBrowserDocumentNavigation } from '@/service/common/linkError';
import nextConfig from '../../../next.config';

vi.mock('@/web/styles/reset.scss', () => ({}));
vi.mock('@scalar/api-reference-react/style.css', () => ({}));
vi.mock('@/web/context/AppShell', () => ({
  default: () => {
    throw new Error('AppShell must not mount for /error/link');
  }
}));

describe('linkError URL serialization, iframe headers & standalone rendering', () => {
  const originalPublicUrl = getTestInstanceConfig().site.publicUrl;
  const originalBaseUrl = serviceEnv.NEXT_PUBLIC_BASE_URL;

  afterEach(() => {
    vi.unstubAllGlobals();
    getTestInstanceConfig().site.publicUrl = originalPublicUrl;
    (serviceEnv as { NEXT_PUBLIC_BASE_URL?: string }).NEXT_PUBLIC_BASE_URL = originalBaseUrl;
  });

  it('serializes Unicode site.publicUrl and deployment basePath into HTTP-header-safe URLs', () => {
    getTestInstanceConfig().site.publicUrl = 'https://示例.test/站点/';
    (serviceEnv as { NEXT_PUBLIC_BASE_URL?: string }).NEXT_PUBLIC_BASE_URL = '/部署';

    const url = getLinkErrorPageUrl(true);
    expect(url).toBe('https://xn--fsq092h.test/%E7%AB%99%E7%82%B9/%E9%83%A8%E7%BD%B2/error/link');
    expect(() => validateHeaderValue('Location', url!)).not.toThrow();

    getTestInstanceConfig().site.publicUrl = '';
    expect(getLinkErrorPageUrl(true)).toBeUndefined();
    const rel = getLinkErrorPageUrl(false);
    expect(rel).toBe('/%E9%83%A8%E7%BD%B2/error/link');
    expect(() => validateHeaderValue('Location', rel!)).not.toThrow();
  });

  it('allows /error/link to render inside iframes across locales while keeping X-Frame-Options: DENY elsewhere', async () => {
    const routes = await loadCustomRoutes({ ...nextConfig, basePath: '' });
    const headersFor = (pathname: string) => {
      const merged = new Map<string, string>();
      for (const rule of routes.headers) {
        if (getPathMatch(rule.source)(pathname)) {
          for (const h of rule.headers) merged.set(h.key, h.value);
        }
      }
      return merged;
    };

    for (const p of ['/en/error/link', '/zh-CN/error/link', '/en/error/link/']) {
      const h = headersFor(p);
      expect(h.get('X-Frame-Options')).toBeUndefined();
      expect(h.get('X-Content-Type-Options')).toBe('nosniff');
      expect(h.get('X-Robots-Tag')).toBe('noindex, nofollow');
    }

    for (const p of ['/en/login', '/zh-CN/login', '/en/error/link/extra']) {
      expect(headersFor(p).get('X-Frame-Options')).toBe('DENY');
    }
  });

  it('renders /error/link via standalone _app path under Markdown sandboxed iframe (opaque origin, no storage)', async () => {
    const { default: App } = await import('@/pages/_app');
    const { default: LinkErrorPage, getServerSideProps } = await import('@/pages/error/link');
    const { default: IframeBlock } = await import('@/components/Markdown/components/Iframe');

    // 验证 Markdown iframe 保持预览隔离（不含 allow-same-origin），且 iframe 导航命中 302 跳转判定
    const iframeHtml = renderToStaticMarkup(
      React.createElement(IframeBlock, {
        code: 'https://preview.example.com/preview/a12345678901234567890123/index.html'
      })
    );
    const sandboxAttr = iframeHtml.match(/sandbox="([^"]+)"/)?.[1];
    expect(sandboxAttr).toContain('allow-scripts');
    expect(sandboxAttr).not.toContain('allow-same-origin');
    expect(
      isBrowserDocumentNavigation({
        method: 'GET',
        headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' }
      })
    ).toBe(true);

    const resolveSsr = async (cookies: Record<string, string>, acceptLanguage: string) => {
      const res = await getServerSideProps({
        req: { cookies, headers: { 'accept-language': acceptLanguage } },
        locale: 'en',
        defaultLocale: 'en'
      } as Parameters<typeof getServerSideProps>[0]);
      if (!('props' in res)) throw new Error('Expected SSR props');
      return await res.props;
    };

    // 无 Cookie 的沙箱 iframe 跟随 302 后按 Accept-Language 最高非零权重解析；同权重保序；有 Cookie 时 Cookie 优先
    const zhProps = await resolveSsr({}, 'zh-CN,zh;q=0.9,en;q=0.8');
    expect(zhProps).toEqual({
      title: '链接错误或已过期',
      desc: '当前访问链接无效或已过期，请重新申请访问地址。'
    });
    expect((await resolveSsr({}, 'zh-CN;q=0.2, en;q=1')).title).toBe('Link Invalid or Expired');
    expect((await resolveSsr({}, 'zh-CN;q=0.8, en;q=0.8')).title).toBe('链接错误或已过期');
    expect((await resolveSsr({ NEXT_LOCALE: 'en' }, 'zh-CN')).title).toBe(
      'Link Invalid or Expired'
    );

    const opaqueDom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'about:blank' });
    const throwSecurity = () => {
      throw new DOMException(
        "The document is sandboxed and lacks the 'allow-same-origin' flag.",
        'SecurityError'
      );
    };
    Object.defineProperty(opaqueDom.window.document, 'cookie', {
      configurable: true,
      get: throwSecurity,
      set: throwSecurity
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', opaqueDom.window);
    vi.stubGlobal('document', opaqueDom.window.document);
    vi.stubGlobal('HTMLElement', opaqueDom.window.HTMLElement);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: throwSecurity });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: throwSecurity });

    try {
      expect(() => globalThis.localStorage).toThrow(/SecurityError|sandboxed/i);
      const container = opaqueDom.window.document.getElementById('root')!;
      const root = createRoot(container);
      await act(async () => {
        root.render(
          React.createElement(App, {
            Component: LinkErrorPage,
            pageProps: zhProps,
            router: { pathname: '/error/link' } as Parameters<typeof App>[0]['router']
          })
        );
      });
      expect(container.textContent).toContain('链接错误或已过期');
      expect(container.textContent).toContain('当前访问链接无效或已过期，请重新申请访问地址。');
      await act(async () => root.unmount());
    } finally {
      for (const key of ['localStorage', 'sessionStorage'] as const) {
        Object.defineProperty(globalThis, key, {
          configurable: true,
          writable: true,
          value: undefined
        });
      }
      opaqueDom.window.close();
    }
  });
});
