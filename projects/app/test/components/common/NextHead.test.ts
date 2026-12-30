// @vitest-environment jsdom
import React, { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import ReactDOMServer from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', '');
  return { siteFavicon: undefined as string | undefined };
});

vi.mock('next/head', () => ({
  default: ({ children }: { children: ReactNode }) => children
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: (
    selector?: (state: { feConfigs: { favicon?: string; systemTitle: string } }) => unknown
  ) => {
    const state = {
      feConfigs: {
        systemTitle: 'Acme',
        ...(mocks.siteFavicon !== undefined ? { favicon: mocks.siteFavicon } : {})
      }
    };
    return selector ? selector(state) : state;
  }
}));

import NextHead from '@/components/common/NextHead';

type NextHeadProps = React.ComponentProps<typeof NextHead>;

const renderHead = (props: NextHeadProps, Component: ComponentType<NextHeadProps> = NextHead) =>
  ReactDOMServer.renderToStaticMarkup(React.createElement(Component, props));

describe('NextHead', () => {
  beforeEach(() => {
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    mocks.siteFavicon = undefined;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    vi.unstubAllEnvs();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('prefixes only internal resources and shows the system name while loading', () => {
    expect(renderHead({ resourceName: 'Support' })).toContain('<title>Acme | Support</title>');
    expect(renderHead({ resourceName: '  ' })).toContain('<title>Acme</title>');
    expect(renderHead({})).toContain('<title>Acme</title>');
  });

  it('keeps the shared app name even when its icon falls back to the site', () => {
    mocks.siteFavicon = '/brand.png';
    const head = renderHead({ title: 'Support', icon: 'core/app/type/simpleFill' });
    expect(head).toContain('<title>Support</title>');
    expect(head).toContain('href="/brand.png"');
  });

  it('restores default /favicon.ico when icon is omitted or bare root', () => {
    expect(renderHead({ title: 'Share', icon: '/editor-avatar.png' })).toContain(
      'href="/editor-avatar.png"'
    );
    expect(renderHead({ title: 'Dashboard', icon: '/' })).toContain('href="/favicon.ico"');
    expect(renderHead({ title: 'Dataset Detail' })).toContain('href="/favicon.ico"');
  });

  it('falls back through site favicon to /favicon.ico when icon or site favicon is unparseable, built-in, or unsafe', () => {
    mocks.siteFavicon = 'https://brand.example.com/custom-favicon.png';

    expect(renderHead({ title: 'Dataset Detail' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    expect(renderHead({ title: 'App Detail', icon: 'core/app/type/simpleFill' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    expect(renderHead({ title: 'External KB', icon: 'core/dataset/commonDatasetColor' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    // 非法端口、缺 host 或含空白的 HTTP(S) 头像地址均应继续回退站点 Favicon
    expect(
      renderHead({ title: 'Bad Port Share', icon: 'https://cdn.example.com:abc/bot.png' })
    ).toContain('href="https://brand.example.com/custom-favicon.png"');
    expect(renderHead({ title: 'Missing Host Share', icon: 'https://' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    expect(
      renderHead({ title: 'Whitespace Share', icon: 'https://cdn.example.com/bot avatar.png' })
    ).toContain('href="https://brand.example.com/custom-favicon.png"');
    expect(renderHead({ title: 'Unsafe 1', icon: '//evil.example.com/a.ico' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    expect(renderHead({ title: 'Unsafe 2', icon: 'javascript:alert(1)' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );
    expect(renderHead({ title: 'Unsafe 3', icon: 'data:image/png;base64,AAAA' })).toContain(
      'href="https://brand.example.com/custom-favicon.png"'
    );

    // 独立分享页传入有效应用头像 URL 时优先展示应用头像
    expect(
      renderHead({ title: 'Shared Bot', icon: 'https://cdn.example.com/bot-avatar.png' })
    ).toContain('href="https://cdn.example.com/bot-avatar.png"');

    // 站点 Favicon 本身不可解析或含空白时，工作台与分享页继续回退到默认 /favicon.ico
    mocks.siteFavicon = 'https://brand.example.com:abc/site.ico';
    expect(renderHead({ title: 'Workbench Bad Site Icon' })).toContain('href="/favicon.ico"');
    expect(
      renderHead({ title: 'Share Bad Both', icon: 'https://cdn.example.com:abc/bot.png' })
    ).toContain('href="/favicon.ico"');

    mocks.siteFavicon = 'https://brand.example.com/site icon.ico';
    expect(renderHead({ title: 'Workbench Whitespace Site Icon' })).toContain(
      'href="/favicon.ico"'
    );
  });

  it('applies NEXT_PUBLIC_BASE_URL prefix via real getWebReqUrl for relative favicons and default fallback', async () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', '/fastgpt/');
    vi.resetModules();
    const { default: SubPathNextHead } = await import('@/components/common/NextHead');

    expect(renderHead({ title: 'Default' }, SubPathNextHead)).toContain(
      'href="/fastgpt/favicon.ico"'
    );

    // 站点 Favicon 端口非法时，在子路径部署下应回退到 /fastgpt/favicon.ico
    mocks.siteFavicon = 'https://brand.example.com:abc/site.ico';
    expect(renderHead({ title: 'Bad Site Port Under SubPath' }, SubPathNextHead)).toContain(
      'href="/fastgpt/favicon.ico"'
    );

    mocks.siteFavicon = '/api/system/img/site-icon.png';
    expect(renderHead({ title: 'Site Relative' }, SubPathNextHead)).toContain(
      'href="/fastgpt/api/system/img/site-icon.png"'
    );
    expect(
      renderHead(
        { title: 'Bad Share Port Under SubPath', icon: 'https://cdn.example.com:abc/bot.png' },
        SubPathNextHead
      )
    ).toContain('href="/fastgpt/api/system/img/site-icon.png"');

    mocks.siteFavicon = '/fastgpt/api/system/img/site-icon.png';
    expect(renderHead({ title: 'Already Prefixed' }, SubPathNextHead)).toContain(
      'href="/fastgpt/api/system/img/site-icon.png"'
    );

    expect(
      renderHead({ title: 'Share Relative', icon: '/api/system/img/bot.png' }, SubPathNextHead)
    ).toContain('href="/fastgpt/api/system/img/bot.png"');
    expect(
      renderHead(
        { title: 'Share External', icon: 'https://cdn.example.com/bot.png' },
        SubPathNextHead
      )
    ).toContain('href="https://cdn.example.com/bot.png"');
  });

  it('syncs a single icon link in document.head across share-to-workbench navigation without touching apple-touch-icon', async () => {
    mocks.siteFavicon = 'https://brand.example.com/site.ico';

    const appleLink = document.createElement('link');
    appleLink.rel = 'apple-touch-icon';
    appleLink.href = '/apple-touch.png';
    document.head.appendChild(appleLink);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. 尚无 Next.js 托管 link 时：创建唯一兜底节点并写入分享页应用头像
    await act(async () => {
      root.render(
        React.createElement(NextHead, {
          title: 'Shared Bot',
          icon: 'https://cdn.example.com/bot.png'
        })
      );
    });

    const initialIcons = document.head.querySelectorAll("link[rel~='icon']");
    expect(initialIcons).toHaveLength(1);
    expect(initialIcons[0]?.getAttribute('href')).toBe('https://cdn.example.com/bot.png');
    expect(initialIcons[0]?.getAttribute('data-fastgpt-favicon')).toBe('true');
    expect(appleLink.getAttribute('href')).toBe('/apple-touch.png');

    // 2. 模拟 Next.js <Head> 注入托管 link 后跳回工作台页面：移除兜底副本并把托管 link 恢复为站点 Favicon
    const nextManagedLink = document.createElement('link');
    nextManagedLink.rel = 'icon';
    nextManagedLink.setAttribute('data-next-head', '');
    nextManagedLink.setAttribute('href', 'https://cdn.example.com/bot.png');
    document.head.appendChild(nextManagedLink);

    await act(async () => {
      root.render(React.createElement(NextHead, { title: 'Dataset Detail' }));
    });

    const restoredIcons = document.head.querySelectorAll("link[rel~='icon']");
    expect(restoredIcons).toHaveLength(1);
    expect(restoredIcons[0]).toBe(nextManagedLink);
    expect(restoredIcons[0]?.getAttribute('href')).toBe('https://brand.example.com/site.ico');
    expect(appleLink.getAttribute('href')).toBe('/apple-touch.png');

    await act(async () => {
      root.unmount();
    });
  });
});
