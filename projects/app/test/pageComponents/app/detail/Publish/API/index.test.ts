import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const permission = vi.hoisted(() => ({ hasManagePer: true }));
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return { AppContext: createContext({ appDetail: { permission } }) };
});
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => React.createElement('p', null, 'No access')
}));
vi.mock('@/web/support/openapi/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/support/openapi/api')>()),
  getOpenApiKeys: async () => [
    {
      _id: 'key',
      name: 'Test key',
      apiKey: '******1234',
      sourceMember: { name: 'Alice', status: 'active' }
    }
  ],
  getOpenApiTags: async () => []
}));

describe('API key publishing selector', () => {
  let host: HTMLDivElement;
  let root: Root;
  let dom: JSDOM;
  let ChakraProvider: typeof import('@chakra-ui/react').ChakraProvider;
  let API: typeof import('@/pageComponents/app/detail/Publish/API').default;
  beforeEach(async () => {
    // App 测试先加载真实服务端 setup，再为页面测试安装浏览器对象。
    dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost',
      pretendToBeVisual: true
    });
    for (const key of [
      'window',
      'document',
      'navigator',
      'Image',
      'HTMLElement',
      'SVGElement',
      'HTMLTableSectionElement',
      'Element',
      'MutationObserver',
      'Node',
      'Event',
      'localStorage'
    ] as const)
      vi.stubGlobal(key, dom.window[key]);
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    dom.window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {}
    })) as any;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    ChakraProvider = (await import('@chakra-ui/react')).ChakraProvider;
    API = (await import('@/pageComponents/app/detail/Publish/API')).default;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });
  it.each([true, false])(
    'keeps selector focus and shows the correct first column when switching key types (manager=%s)',
    async (canManage) => {
      permission.hasManagePer = canManage;
      await act(async () =>
        root.render(
          React.createElement(ChakraProvider, null, React.createElement(API, { appId: 'app' }))
        )
      );
      const [app, personal] = [...host.querySelectorAll('button')];
      const previousInput = host.querySelector('input');
      if (previousInput) previousInput.value = 'Old filter';
      else expect(host.textContent).toContain('No access');
      personal.focus();
      await act(async () => personal.click());
      expect(host.querySelectorAll('button')[1]).toBe(personal);
      expect(document.activeElement).toBe(personal);
      expect(personal.getAttribute('aria-pressed')).toBe('true');
      expect(host.querySelector('thead th')?.textContent).toBe('common:Name');
      expect(host.querySelector('tbody td')?.textContent).toBe('Test key');
      expect(host.querySelector('input')).not.toBe(previousInput);
      expect(host.querySelector('input')!.value).toBe('');
      app.focus();
      await act(async () => app.click());
      expect(document.activeElement).toBe(app);
      expect(app.getAttribute('aria-pressed')).toBe('true');
      if (canManage) {
        expect(host.querySelector('thead th')?.textContent).toBe('apikey:owner_member');
        expect(host.querySelector('tbody td')?.textContent).toBe('Alice');
      } else {
        expect(host.querySelector('table')).toBeNull();
      }
    }
  );
});
