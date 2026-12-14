import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProbeConnectionResponse } from '@fastgpt/global/openapi/admin/system/instanceConfig/probe';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/web/common/api/request', () => ({ POST: mocks.post }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: any) => React.createElement('div', null, children),
  Flex: ({ children }: any) => React.createElement('div', null, children),
  HStack: ({ children }: any) => React.createElement('div', null, children),
  Tag: ({ children }: any) => React.createElement('span', null, children),
  Text: ({ children }: any) => React.createElement('span', null, children),
  Input: React.forwardRef(function Input({ value, onChange, placeholder }: any, ref: any) {
    return React.createElement('input', { ref, value, onChange, placeholder });
  }),
  Button: ({ children, onClick, isDisabled, isLoading }: any) =>
    React.createElement(
      'button',
      { onClick, disabled: isDisabled, 'data-loading': isLoading },
      children
    )
}));
vi.mock('@/pageComponents/admin/settings/AdminReadonlyInput', () => ({
  default: ({ value }: any) => React.createElement('span', null, value)
}));

import ConnectivityTestInput from '@/pageComponents/admin/settings/ConnectivityTestInput';

let dom: JSDOM;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  mocks.post.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('ConnectivityTestInput', () => {
  it.each(['agentSandboxWsProxy', 'agentSandboxPreviewProxy'] as const)(
    'submits the current %s address without credentials and clears obsolete results',
    async (service) => {
      const url = service === 'agentSandboxWsProxy' ? 'wss://proxy.test' : 'https://preview.test';
      mocks.post.mockResolvedValue({ connected: true, status: 200, responseTimeMs: 8 });
      await act(async () =>
        root.render(React.createElement(ConnectivityTestInput, { value: url, service }))
      );
      await act(async () => container.querySelector('button')!.click());
      expect(mocks.post).toHaveBeenCalledWith({
        url: '/admin/system/config/probe',
        data: {
          url,
          service,
          timeoutMs: 5000
        }
      });
      expect(container.textContent).toContain('admin:probe_connected');
      await act(async () =>
        root.render(React.createElement(ConnectivityTestInput, { value: '', service }))
      );
      expect(container.textContent).not.toContain('admin:probe_connected');
      expect(container.querySelector('button')?.disabled).toBe(true);
    }
  );

  it('disables the test action for an empty or whitespace-only address', async () => {
    for (const value of ['', '   ']) {
      await act(async () =>
        root.render(React.createElement(ConnectivityTestInput, { value, service: 'codeSandbox' }))
      );
      expect(container.querySelector('button')?.disabled).toBe(true);
      await act(async () => container.querySelector('button')!.click());
    }
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('tests the latest sandbox credentials and ignores an older response after they change', async () => {
    let resolveOld!: (value: ProbeConnectionResponse) => void;
    mocks.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        })
    );
    mocks.post.mockResolvedValueOnce({ connected: true, status: 200, responseTimeMs: 12 });

    const render = (token: string | undefined, value = 'http://sandbox') =>
      root.render(
        React.createElement(ConnectivityTestInput, {
          isEditable: true,
          service: 'codeSandbox',
          value,
          token,
          useStoredToken: token === undefined
        })
      );
    await act(async () => render(undefined));
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenNthCalledWith(1, {
      url: '/admin/system/config/probe',
      data: {
        url: 'http://sandbox',
        timeoutMs: 5000,
        service: 'codeSandbox',
        useStoredToken: true
      }
    });

    await act(async () => render('draft-token'));
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenNthCalledWith(2, {
      url: '/admin/system/config/probe',
      data: {
        url: 'http://sandbox',
        timeoutMs: 5000,
        service: 'codeSandbox',
        token: 'draft-token',
        useStoredToken: false
      }
    });
    expect(container.textContent).toContain('admin:probe_connected');
    expect(container.textContent).toContain('12ms');

    await act(async () =>
      resolveOld({ connected: false, responseTimeMs: 0, errorCode: 'refused' })
    );
    expect(container.textContent).toContain('admin:probe_connected');
    expect(container.textContent).not.toContain('admin:probe_error_refused');
    await act(async () => render('draft-token', 'http://new-sandbox'));
    expect(container.textContent).not.toContain('admin:probe_connected');

    await act(async () => render(''));
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenLastCalledWith({
      url: '/admin/system/config/probe',
      data: {
        url: 'http://sandbox',
        timeoutMs: 5000,
        service: 'codeSandbox',
        token: '',
        useStoredToken: false
      }
    });
  });

  it('forwards stored credential flag for opensandbox probes', async () => {
    mocks.post.mockResolvedValueOnce({ connected: true, status: 200, responseTimeMs: 9 });
    await act(async () =>
      root.render(
        React.createElement(ConnectivityTestInput, {
          isEditable: true,
          service: 'opensandbox',
          value: 'http://localhost:8090',
          useStoredToken: true
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenLastCalledWith({
      url: '/admin/system/config/probe',
      data: {
        url: 'http://localhost:8090',
        timeoutMs: 5000,
        service: 'opensandbox',
        useStoredToken: true
      }
    });
  });

  it('keeps generic probes compatible and omits credentials for MCP probes', async () => {
    mocks.post.mockResolvedValue({ connected: false, responseTimeMs: 7, errorCode: 'response' });
    await act(async () =>
      root.render(
        React.createElement(ConnectivityTestInput, {
          value: 'http://provider',
          testPath: '/health',
          isEditable: true
        })
      )
    );
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenLastCalledWith({
      url: '/admin/system/config/probe',
      data: {
        url: 'http://provider/health',
        timeoutMs: 5000
      }
    });
    expect(container.textContent).toContain('admin:probe_error_response');

    await act(async () =>
      root.render(
        React.createElement(ConnectivityTestInput, {
          value: 'http://mcp',
          service: 'mcpSse',
          token: 'not-sent',
          isEditable: true
        })
      )
    );
    expect(container.textContent).not.toContain('admin:probe_error_response');
    await act(async () => container.querySelector('button')!.click());
    expect(mocks.post).toHaveBeenLastCalledWith({
      url: '/admin/system/config/probe',
      data: {
        url: 'http://mcp',
        timeoutMs: 5000,
        service: 'mcpSse'
      }
    });
  });

  it('does not revive a pending result after credentials change away and back', async () => {
    let resolveOld!: (value: ProbeConnectionResponse) => void;
    mocks.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        })
    );
    const render = (token: string) =>
      root.render(
        React.createElement(ConnectivityTestInput, {
          value: 'http://sandbox',
          service: 'codeSandbox',
          token,
          isEditable: true
        })
      );
    await act(async () => render('first'));
    await act(async () => container.querySelector('button')!.click());
    await act(async () => render('second'));
    await act(async () => render('first'));
    await act(async () => resolveOld({ connected: true, status: 200, responseTimeMs: 4 }));
    expect(container.textContent).not.toContain('admin:probe_connected');
    expect(container.querySelector('button')?.getAttribute('data-loading')).toBe('false');
  });

  it('parses probe responses with ProbeConnectionResponseSchema and degrades unknown future errorCode to unknown copy', async () => {
    mocks.post.mockResolvedValueOnce({
      connected: false,
      responseTimeMs: 2,
      errorCode: 'future_code'
    });
    await act(async () =>
      root.render(React.createElement(ConnectivityTestInput, { value: 'https://example.test' }))
    );
    await act(async () => container.querySelector('button')!.click());
    expect(container.textContent).toContain('admin:probe_failed');
    expect(container.textContent).toContain('admin:probe_error_unknown');

    // 省略 errorCode 时沿用服务端返回文案，不虚构 unknown 提示。
    mocks.post.mockResolvedValueOnce({
      connected: false,
      responseTimeMs: 3,
      error: 'custom probe error'
    });
    await act(async () => container.querySelector('button')!.click());
    expect(container.textContent).toContain('custom probe error');
    expect(container.textContent).not.toContain('admin:probe_error_unknown');

    // 响应结构损坏时降级为通用请求失败文案，不抛出未捕获异常。
    mocks.post.mockResolvedValueOnce({});
    await act(async () => container.querySelector('button')!.click());
    expect(container.textContent).toContain('admin:probe_failed');
    expect(container.textContent).toContain('admin:probe_request_failed');
  });
});
