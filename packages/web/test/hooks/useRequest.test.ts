// @vitest-environment jsdom

import React from 'react';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zhCNCommon from '../../i18n/zh-CN/common.json';
import { useRequest } from '../../hooks/useRequest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn()
}));

vi.mock('../../hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));

// next-i18next 使用 CJS 版 react-i18next，测试 Provider 保持同源上下文。
const require = createRequire(import.meta.url);
const { I18nextProvider } = createRequire(require.resolve('next-i18next'))(
  'react-i18next'
) as typeof import('react-i18next');

describe('useRequest errorToast localization', () => {
  let i18n: ReturnType<typeof createInstance>;

  beforeEach(async () => {
    vi.clearAllMocks();
    i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: false,
      defaultNS: 'common',
      ns: ['common'],
      resources: {
        'zh-CN': {
          common: zhCNCommon
        }
      },
      react: { useSuspense: false }
    });
  });

  const runFailingRequest = async (options?: Parameters<typeof useRequest>[1]) => {
    let runAsync!: () => Promise<unknown>;
    const Harness = () => {
      const req = useRequest(async () => {
        throw new Error();
      }, options);
      runAsync = req.runAsync;
      return null;
    };

    renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n }, React.createElement(Harness))
    );
    await expect(runAsync()).rejects.toThrow();
  };

  it('translates the default common:Error fallback into Chinese when error has no message', async () => {
    await runFailingRequest();

    expect(mocks.toast).toHaveBeenCalledWith({
      title: '错误',
      status: 'error'
    });
  });

  it('preserves custom plain-text errorToast verbatim', async () => {
    await runFailingRequest({ errorToast: '自定义失败提示' });

    expect(mocks.toast).toHaveBeenCalledWith({
      title: '自定义失败提示',
      status: 'error'
    });
  });

  it('suppresses error toast when errorToast is empty string', async () => {
    await runFailingRequest({ errorToast: '' });

    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
