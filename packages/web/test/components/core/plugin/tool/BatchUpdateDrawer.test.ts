// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '../../../../../styles/theme';

const toastMock = vi.fn();

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' }
  })
}));
vi.mock('../../../../../hooks/useToast', () => ({
  useToast: () => ({ toast: toastMock })
}));
vi.mock('../../../../../components/core/plugin/tool/ToolDetail', () => ({
  drawerScrollbarStyles: {},
  useToolDetail: () => ({
    parentTool: { name: 'Tool A', icon: '' },
    isToolSet: false,
    subTools: [],
    readmeContent: '',
    loadingDetail: false
  }),
  ToolDetailBody: ({ actions }: { actions?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'tool-detail-body' }, actions)
}));

import BatchUpdateDrawer, {
  type BatchUpdateResult
} from '../../../../../components/core/plugin/tool/BatchUpdateDrawer';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('BatchUpdateDrawer', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    toastMock.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
  });

  it('delegates post-write success feedback to parent and emits one error toast on write rejection', async () => {
    const updatableTools = [
      { id: 'tool-a', name: 'Tool A', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const onUpdate = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Network down'));

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, {
            isOpen: true,
            onClose: vi.fn(),
            updatableTools,
            onBatchUpdate: vi.fn().mockResolvedValue([]),
            onUpdate,
            onDelete: vi.fn(),
            isBatchUpdating: false
          })
        )
      );
    });

    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent?.includes('Tool A'))
        ?.click();
    });
    const updateBtn = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:custom_plugin_update')
      )!;

    await act(async () => {
      updateBtn().click();
      await flushPromises();
    });
    expect(toastMock).not.toHaveBeenCalled();

    await act(async () => {
      updateBtn().click();
      await flushPromises();
    });
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('prunes stale selection counts and disables submit when updatableTools becomes empty', async () => {
    const toolA = {
      id: 'tool-a',
      name: 'Tool A',
      icon: '',
      version: '2.0.0',
      installed: true,
      update: true
    };
    const commonProps = {
      isOpen: true,
      onClose: vi.fn(),
      onBatchUpdate: vi.fn().mockResolvedValue([]),
      onUpdate: vi.fn().mockResolvedValue(undefined),
      onDelete: vi.fn(),
      isBatchUpdating: false
    };

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, { ...commonProps, updatableTools: [toolA] })
        )
      );
    });
    await act(async () => {
      document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    });
    const getSubmit = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;
    expect(getSubmit().textContent).toBe('app:toolkit_update_selected:{"count":1}');

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, { ...commonProps, updatableTools: [] })
        )
      );
    });
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);
    expect(getSubmit().textContent).toBe('app:toolkit_update_selected:{"count":0}');
    expect(getSubmit().disabled).toBe(true);
  });

  it('keeps drawer open with failed tool on partial failure, ignores stale resolution after close, and closes on clean success', async () => {
    const updatableTools = [
      { id: 'tool-a', name: 'Tool A', icon: '', version: '2.0.0', installed: true, update: true },
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const staleDeferred = createDeferred<BatchUpdateResult>();
    const onClose = vi.fn();
    const onBatchUpdate = vi
      .fn<(toolIds: string[]) => Promise<BatchUpdateResult>>()
      .mockResolvedValueOnce({
        failures: [{ toolId: 'tool-b', reason: 'B rejected' }],
        allSucceeded: false
      })
      .mockImplementationOnce(() => staleDeferred.promise)
      .mockResolvedValueOnce({ failures: [], allSucceeded: true });

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, {
            isOpen: true,
            onClose,
            updatableTools,
            onBatchUpdate,
            onUpdate: vi.fn().mockResolvedValue(undefined),
            onDelete: vi.fn(),
            isBatchUpdating: false
          })
        )
      );
    });

    const getSubmit = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;
    const checkboxes = () =>
      Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));

    await act(async () => {
      checkboxes()[0].click();
      checkboxes()[1].click();
    });
    await act(async () => {
      getSubmit().click();
      await flushPromises();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(getSubmit().textContent).toBe('app:toolkit_update_selected:{"count":1}');

    // Start retry (hangs), close drawer via Escape, then resolve stale request -> must not call onClose again.
    await act(async () => {
      getSubmit().click();
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const closeCallsBefore = onClose.mock.calls.length;
    expect(closeCallsBefore).toBe(1);
    await act(async () => {
      staleDeferred.resolve({ failures: [], allSucceeded: true });
      await flushPromises();
    });
    expect(onClose.mock.calls.length).toBe(closeCallsBefore);

    // Fresh clean success auto-closes drawer.
    await act(async () => {
      checkboxes()[0].click();
    });
    await act(async () => {
      getSubmit().click();
      await flushPromises();
    });
    expect(onBatchUpdate).toHaveBeenLastCalledWith(['tool-a']);
    expect(onClose).toHaveBeenCalledTimes(closeCallsBefore + 1);
  });

  it('uses a native focusable retry button that stays mounted/focused while pending and does not bubble to uncheck', async () => {
    const updatableTools = [
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true },
      { id: 'tool-c', name: 'Tool C', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const retryDeferred = createDeferred<BatchUpdateResult>();
    const onBatchUpdate = vi
      .fn<(toolIds: string[]) => Promise<BatchUpdateResult>>()
      .mockResolvedValueOnce({
        failures: [{ toolId: 'tool-b', reason: 'First failure' }],
        allSucceeded: false
      })
      .mockImplementationOnce(() => retryDeferred.promise)
      .mockResolvedValueOnce({
        failures: [{ toolId: 'tool-b', reason: 'Third failure' }],
        allSucceeded: false
      });

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, {
            isOpen: true,
            onClose: vi.fn(),
            updatableTools,
            onBatchUpdate,
            onUpdate: vi.fn().mockResolvedValue(undefined),
            onDelete: vi.fn(),
            isBatchUpdating: false
          })
        )
      );
    });

    const getSubmit = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;
    await act(async () => {
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].click();
    });
    await act(async () => {
      getSubmit().click();
      await flushPromises();
    });
    await act(async () => {
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click();
    });
    expect(getSubmit().textContent).toBe('app:toolkit_update_selected:{"count":2}');

    const retryBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="app:toolkit_retry_update"]'
    )!;
    expect(retryBtn.type).toBe('button');
    retryBtn.focus();
    expect(document.activeElement).toBe(retryBtn);

    const retryClasses = Array.from(retryBtn.classList);
    const hasVisibleFocusRing = Array.from(document.styleSheets)
      .flatMap((sheet) => {
        try {
          return Array.from(sheet.cssRules);
        } catch {
          return [];
        }
      })
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule && 'style' in rule)
      .filter((rule) =>
        rule.selectorText
          .split(',')
          .map((s) => s.trim())
          .some((selector) =>
            retryClasses.some(
              (cls) =>
                selector.includes(`.${cls}:focus-visible`) ||
                selector.includes(`.${cls}[data-focus-visible]`)
            )
          )
      )
      .some((rule) => {
        const css = rule.cssText;
        return (
          /\boutline\s*:\s*2px\s+solid\b/i.test(css) &&
          (/outline-color\s*:\s*var\(--chakra-colors-primary-600\)/i.test(css) ||
            /primary-600/i.test(css)) &&
          /\boutline-offset\s*:\s*2px\b/i.test(css) &&
          !/\boutline\s*:\s*none\b/i.test(css)
        );
      });
    expect(hasVisibleFocusRing).toBe(true);

    // Click retry (pending): same DOM node stays mounted & focused, duplicate click ignored.
    await act(async () => {
      retryBtn.click();
    });
    expect(
      document.querySelector<HTMLButtonElement>('button[aria-label="app:toolkit_retry_update"]')
    ).toBe(retryBtn);
    expect(document.activeElement).toBe(retryBtn);
    expect(retryBtn.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      retryBtn.click();
    });
    expect(onBatchUpdate).toHaveBeenCalledTimes(2);

    // Repeat failure keeps focus on the same button & selection count stays 2.
    await act(async () => {
      retryDeferred.resolve({
        failures: [{ toolId: 'tool-b', reason: 'Second failure' }],
        allSucceeded: false
      });
      await flushPromises();
    });
    expect(document.activeElement).toBe(retryBtn);
    expect(retryBtn.getAttribute('aria-disabled')).toBe('false');
    expect(getSubmit().textContent).toBe('app:toolkit_update_selected:{"count":2}');

    await act(async () => {
      retryBtn.click();
      await flushPromises();
    });
    expect(onBatchUpdate).toHaveBeenCalledTimes(3);
    expect(onBatchUpdate).toHaveBeenLastCalledWith(['tool-b']);
  });

  it('keeps drawer open on newly opened detail C when pending batch B succeeds', async () => {
    const toolB = {
      id: 'tool-b',
      name: 'Tool B',
      icon: '',
      version: '2.0.0',
      installed: true,
      update: true
    };
    const toolC = {
      id: 'tool-c',
      name: 'Tool C',
      icon: '',
      version: '2.0.0',
      installed: true,
      update: true
    };
    const batchB = createDeferred<BatchUpdateResult>();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, {
            isOpen: true,
            onClose,
            updatableTools: [toolB, toolC],
            onBatchUpdate: vi.fn().mockImplementationOnce(() => batchB.promise),
            onUpdate: vi.fn().mockResolvedValue(undefined),
            onDelete: vi.fn(),
            isBatchUpdating: false
          })
        )
      );
    });

    await act(async () => {
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].click();
    });
    const submitBtn = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    )!;
    await act(async () => {
      submitBtn.click();
    });

    // While B is pending, user opens C detail view.
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent?.includes('Tool C'))
        ?.click();
    });
    expect(document.querySelector('[data-testid="tool-detail-body"]')).toBeTruthy();

    await act(async () => {
      batchB.resolve({ failures: [], allSucceeded: true });
      await flushPromises();
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="tool-detail-body"]')).toBeTruthy();
  });

  it('auto-closes drawer after batch B succeeds even when user previously updated A from detail view', async () => {
    const toolA = {
      id: 'tool-a',
      name: 'Tool A',
      icon: '',
      version: '2.0.0',
      installed: true,
      update: true
    };
    const toolB = {
      id: 'tool-b',
      name: 'Tool B',
      icon: '',
      version: '2.0.0',
      installed: true,
      update: true
    };
    const onClose = vi.fn();
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const onBatchUpdate = vi.fn().mockResolvedValue({ failures: [], allSucceeded: true });

    const renderTools = async (tools: (typeof toolA)[]) => {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            { theme },
            React.createElement(BatchUpdateDrawer, {
              isOpen: true,
              onClose,
              updatableTools: tools,
              onBatchUpdate,
              onUpdate,
              onDelete: vi.fn(),
              isBatchUpdating: false
            })
          )
        );
      });
    };

    await renderTools([toolA, toolB]);

    // Open A detail and update A single -> A leaves updatableTools.
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent?.includes('Tool A'))
        ?.click();
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent?.includes('app:custom_plugin_update'))
        ?.click();
      await flushPromises();
    });
    await renderTools([toolB]);

    // Now select and batch-update B -> drawer must auto-close cleanly (no empty drawer left behind).
    await act(async () => {
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0].click();
    });
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent?.includes('app:toolkit_update_selected'))
        ?.click();
      await flushPromises();
    });

    expect(onBatchUpdate).toHaveBeenCalledWith(['tool-b']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
