import { JSDOM } from 'jsdom';
import React, { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppProps } from 'next/app';
import AppShell from '@/web/context/AppShell';
import {
  resolveSystemInstanceConfig,
  getDomainDefaultConfig
} from '@fastgpt/global/common/system/config/schema';
import { buildSystemFrontendConfig } from '@fastgpt/service/common/system/systemInstanceConfig/frontend';

const mocks = vi.hoisted(() => ({
  router: {
    isReady: false,
    pathname: '/dashboard/agent',
    query: {} as Record<string, string>
  },
  initializeApp: vi.fn(),
  initializeLayout: vi.fn(),
  languageReady: true,
  feConfigs: {} as Record<string, unknown>,
  subscribeLanguage: vi.fn(() => ({ i18n: { language: 'en' } }))
}));

vi.mock('next/router', () => ({ useRouter: () => mocks.router }));
vi.mock('next/script', () => ({ default: () => null }));
vi.mock('@/web/context/useInitApp', () => ({
  useInitApp: () => {
    useEffect(() => {
      mocks.initializeApp(mocks.router.query);
    }, []);
    return { feConfigs: mocks.feConfigs, scripts: [], title: 'FastGPT' };
  }
}));
vi.mock('@/components/Layout', () => ({
  default: ({ children }: { children: React.ReactNode }) => {
    useEffect(() => {
      mocks.initializeLayout(mocks.router.query);
    }, []);
    return children;
  }
}));
vi.mock('@/web/context/QueryClient', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@/web/context/ChakraUI', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/context/useSystem', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/i18n/ClientI18nGate', () => ({
  default: ({ children }: { children: React.ReactNode }) => (mocks.languageReady ? children : null)
}));
vi.mock('@fastgpt/web/i18n/ClientI18nBoundary', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}));
vi.mock('next-i18next', () => ({ useTranslation: mocks.subscribeLanguage }));
vi.mock('next/head', async () => {
  const { createPortal } = await import('react-dom');
  return {
    default: ({ children }: { children: React.ReactNode }) => createPortal(children, document.head)
  };
});
vi.mock('@fastgpt/web/common/system/utils', () => ({ getWebReqUrl: (url: string) => url }));
vi.mock('@/web/common/utils/errorLogger', () => ({ errorLogger: { init: vi.fn() } }));
vi.mock('@/web/common/system/env', () => ({ appClientEnv: {} }));

describe('AppShell startup boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;
  const Page = () => React.createElement('div', null, 'business-page');
  const render = async (clientOnly: boolean) => {
    await act(async () =>
      root.render(
        React.createElement(AppShell, {
          Component: Page,
          pageProps: {},
          router: mocks.router as unknown as AppProps['router'],
          clientOnly
        })
      )
    );
  };

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.router.isReady = false;
    mocks.router.query = {};
    mocks.router.pathname = '/dashboard/agent';
    mocks.languageReady = true;
    mocks.feConfigs = {};
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.close();
    vi.unstubAllGlobals();
  });

  it('also gates application and Layout initialization until CSR query is ready', async () => {
    await render(true);
    expect(mocks.initializeApp).not.toHaveBeenCalled();
    expect(mocks.initializeLayout).not.toHaveBeenCalled();
    expect(container.textContent).toBe('');

    mocks.router.isReady = true;
    mocks.router.query = { parentId: 'folder-1', couponCode: 'SAVE20' };
    await render(true);

    expect(mocks.initializeApp).toHaveBeenCalledExactlyOnceWith(mocks.router.query);
    expect(mocks.initializeLayout).toHaveBeenCalledExactlyOnceWith(mocks.router.query);
    expect(container.textContent).toBe('business-page');
  });

  it('waits for both language resources and route readiness', async () => {
    mocks.languageReady = false;
    mocks.router.isReady = true;
    await render(true);
    expect(mocks.initializeApp).not.toHaveBeenCalled();
    // 语言未就绪时，外层仅订阅状态，不能隐式请求默认 common namespace。
    expect(mocks.subscribeLanguage).toHaveBeenCalledWith([]);

    mocks.languageReady = true;
    await render(true);
    expect(mocks.initializeApp).toHaveBeenCalledOnce();
  });

  it.each(['/chat', '/chat/share'])(
    'keeps %s server content outside CSR startup gates',
    (pathname) => {
      mocks.router.pathname = pathname;
      mocks.languageReady = false;

      expect(
        renderToString(
          React.createElement(AppShell, {
            Component: Page,
            pageProps: {},
            router: mocks.router as unknown as AppProps['router'],
            clientOnly: false
          })
        )
      ).toContain('business-page');
    }
  );

  it('renders the current projected description as metadata and clears the prior value', async () => {
    mocks.router.isReady = true;
    for (const description of ['owned-description-a', 'owned-description-b', '']) {
      mocks.feConfigs = buildSystemFrontendConfig(
        resolveSystemInstanceConfig({ site: { description } }),
        { commercialService: true }
      );
      await render(true);
      expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
        description || getDomainDefaultConfig('site').description || 'common:system_intro'
      );
    }
  });

  it('renders /error/link without mounting Layout or injecting default metadata', async () => {
    mocks.router.isReady = true;
    mocks.router.pathname = '/error/link';
    await render(true);

    expect(mocks.initializeLayout).not.toHaveBeenCalled();
    expect(document.querySelector('meta[name="description"]')).toBeNull();
    expect(container.textContent).toBe('business-page');
  });
});
