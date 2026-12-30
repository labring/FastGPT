// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import ReactDOMServer from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  subRoute: '',
  siteFavicon: undefined as string | undefined
}));

vi.mock('next/head', () => ({
  default: ({ children }: { children: ReactNode }) => children
}));

vi.mock('@fastgpt/web/common/system/utils', () => ({
  getWebReqUrl: (url = '') => {
    if (!url) return '/';
    if (!mocks.subRoute) return url;
    if (!url.startsWith('/') || url.startsWith(mocks.subRoute)) return url;
    return `${mocks.subRoute}${url}`;
  }
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: (selector?: (state: { feConfigs: { favicon?: string } }) => unknown) => {
    const state = {
      feConfigs: {
        ...(mocks.siteFavicon !== undefined ? { favicon: mocks.siteFavicon } : {})
      }
    };
    return selector ? selector(state) : state;
  }
}));

import NextHead from '@/components/common/NextHead';

const renderHead = (props: { title?: string; icon?: string; desc?: string; robots?: string }) =>
  ReactDOMServer.renderToStaticMarkup(React.createElement(NextHead, props));

describe('NextHead', () => {
  beforeEach(() => {
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    mocks.subRoute = '';
    mocks.siteFavicon = undefined;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('restores default /favicon.ico when icon is omitted or bare root', () => {
    expect(renderHead({ title: 'Share', icon: '/editor-avatar.png' })).toContain(
      'href="/editor-avatar.png"'
    );
    expect(renderHead({ title: 'Dashboard', icon: '/' })).toContain('href="/favicon.ico"');
    expect(renderHead({ title: 'Dataset Detail' })).toContain('href="/favicon.ico"');
  });

  it('preserves admin-configured site favicon when icon is omitted, a built-in key, or unsafe', () => {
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
  });

  it('applies NEXT_PUBLIC_BASE_URL prefix to relative favicons and default /favicon.ico without altering HTTP(S) URLs', () => {
    mocks.subRoute = '/fastgpt';

    expect(renderHead({ title: 'Default' })).toContain('href="/fastgpt/favicon.ico"');

    mocks.siteFavicon = '/api/system/img/site-icon.png';
    expect(renderHead({ title: 'Site Relative' })).toContain(
      'href="/fastgpt/api/system/img/site-icon.png"'
    );

    expect(renderHead({ title: 'Share Relative', icon: '/api/system/img/bot.png' })).toContain(
      'href="/fastgpt/api/system/img/bot.png"'
    );
    expect(
      renderHead({ title: 'Share External', icon: 'https://cdn.example.com/bot.png' })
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
