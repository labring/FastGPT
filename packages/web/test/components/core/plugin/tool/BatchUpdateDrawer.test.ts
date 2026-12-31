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
  useToast: () => ({
    toast: toastMock
  })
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

  it('delegates post-write success/refresh feedback to parent and emits one error toast on write rejection', async () => {
    const updatableTools = [
      {
        id: 'tool-a',
        name: 'Tool A',
        icon: '',
        version: '2.0.0',
        installed: true,
        update: true
      }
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

    const openDetailButton = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Tool A')
    );
    expect(openDetailButton).toBeTruthy();

    await act(async () => {
      openDetailButton!.click();
      await flushPromises();
    });

    const getUpdateButton = () =>
      Array.from(document.querySelectorAll('button')).find(
        (el) => el.textContent?.trim() === 'app:custom_plugin_update'
      );

    expect(getUpdateButton()).toBeTruthy();

    // Resolved write (whether refresh succeeded or failed): parent owns the toast, drawer emits none.
    await act(async () => {
      getUpdateButton()!.click();
      await flushPromises();
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(toastMock).not.toHaveBeenCalled();

    // Rejected write: drawer records failure and emits exactly one error toast.
    await act(async () => {
      getUpdateButton()!.click();
      await flushPromises();
    });
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith({
      title: 'Network down',
      status: 'error'
    });
  });

  it('excludes in-flight tools from select-all and batch submission while keeping detail read-only and allowing B to submit independently', async () => {
    const updatableTools = [
      {
        id: 'tool-a',
        name: 'Tool A',
        icon: '',
        version: '2.0.0',
        installed: true,
        update: true
      },
      {
        id: 'tool-b',
        name: 'Tool B',
        icon: '',
        version: '2.0.0',
        installed: true,
        update: true
      }
    ];

    const onBatchUpdate = vi.fn().mockResolvedValue([]);
    const onUpdate = vi.fn().mockResolvedValue(undefined);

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
            onUpdate,
            onDelete: vi.fn(),
            isBatchUpdating: true,
            singleUpdatingToolIds: new Set(['tool-a']),
            canDeleteTool: (tool) => tool.id !== 'tool-a'
          })
        )
      );
    });

    const checkboxes = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    );
    // Row checkboxes: tool-a (disabled), tool-b (enabled); Footer: select-all (enabled).
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes[0].disabled).toBe(true);
    expect(checkboxes[1].disabled).toBe(false);
    expect(checkboxes[2].disabled).toBe(false);

    // Clicking Select All selects ONLY tool-b (count = 1), never in-flight tool-a.
    await act(async () => {
      checkboxes[2].click();
      await flushPromises();
    });

    const submitButton = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    );
    expect(submitButton?.textContent).toBe('app:toolkit_update_selected:{"count":1}');
    expect(submitButton?.disabled).toBe(false);

    // Submitting sends ONLY tool-b independently while tool-a is still hanging.
    await act(async () => {
      submitButton!.click();
      await flushPromises();
    });
    expect(onBatchUpdate).toHaveBeenCalledTimes(1);
    expect(onBatchUpdate).toHaveBeenCalledWith(['tool-b']);

    // Clicking in-flight tool-a still opens detail view, but Update button is disabled and triggers zero writes.
    const openDetailA = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Tool A')
    );
    expect(openDetailA).toBeTruthy();

    await act(async () => {
      openDetailA!.click();
      await flushPromises();
    });

    const detailUpdateButton = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:custom_plugin_update')
    );
    expect(detailUpdateButton).toBeTruthy();
    expect(detailUpdateButton?.disabled).toBe(true);

    await act(async () => {
      detailUpdateButton!.click();
      await flushPromises();
    });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('prunes stale selection counts and disables submit when updatableTools becomes empty', async () => {
    const updatableTools = [
      {
        id: 'tool-a',
        name: 'Tool A',
        icon: '',
        version: '2.0.0',
        installed: true,
        update: true
      }
    ];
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
          React.createElement(BatchUpdateDrawer, {
            ...commonProps,
            updatableTools
          })
        )
      );
    });

    const initialCheckboxes = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    );
    await act(async () => {
      initialCheckboxes[0].click();
      await flushPromises();
    });
    expect(
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )?.textContent
    ).toBe('app:toolkit_update_selected:{"count":1}');

    // Re-render with empty updatableTools: visible count drops to 0 and both select-all and submit disable.
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(BatchUpdateDrawer, {
            ...commonProps,
            updatableTools: []
          })
        )
      );
      await flushPromises();
    });

    const selectAllAfterEmpty = document.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const submitAfterEmpty = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    );
    expect(selectAllAfterEmpty?.disabled).toBe(true);
    expect(submitAfterEmpty?.textContent).toBe('app:toolkit_update_selected:{"count":0}');
    expect(submitAfterEmpty?.disabled).toBe(true);
  });

  it('keeps drawer open with failed tool reason, retry button, and selection across both parallel return orders', async () => {
    const updatableTools = [
      { id: 'tool-a', name: 'Tool A', icon: '', version: '2.0.0', installed: true, update: true },
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true }
    ];

    for (const order of ['b-fails-first', 'a-fails-first'] as const) {
      const batchA = createDeferred<BatchUpdateResult>();
      const batchB = createDeferred<BatchUpdateResult>();
      const onClose = vi.fn();
      const onBatchUpdate = vi
        .fn<(toolIds: string[]) => Promise<BatchUpdateResult>>()
        .mockImplementationOnce(() => batchA.promise)
        .mockImplementationOnce(() => batchB.promise)
        .mockResolvedValueOnce({ failures: [], allSucceeded: true });

      const renderDrawer = async (busyIds: string[] = []) => {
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
                isBatchUpdating: busyIds.length > 0,
                singleUpdatingToolIds: new Set(busyIds)
              })
            )
          );
        });
      };

      await renderDrawer();

      // Check A and submit A (hangs).
      let checkboxes = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      await act(async () => {
        checkboxes[0].click();
      });
      const getSubmitBtn = () =>
        Array.from(document.querySelectorAll('button')).find((el) =>
          el.textContent?.includes('app:toolkit_update_selected')
        )!;
      await act(async () => {
        getSubmitBtn().click();
      });
      await renderDrawer(['tool-a']);

      // Check B and submit B (hangs).
      checkboxes = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      );
      await act(async () => {
        checkboxes[1].click();
      });
      await act(async () => {
        getSubmitBtn().click();
      });
      await renderDrawer(['tool-a', 'tool-b']);

      if (order === 'b-fails-first') {
        await act(async () => {
          batchB.resolve({
            failures: [{ toolId: 'tool-b', reason: 'B rejected' }],
            allSucceeded: false
          });
          await flushPromises();
        });
        await renderDrawer(['tool-a']);

        await act(async () => {
          batchA.resolve({ failures: [], allSucceeded: true });
          await flushPromises();
        });
        await renderDrawer([]);
      } else {
        await act(async () => {
          batchA.resolve({
            failures: [{ toolId: 'tool-a', reason: 'A rejected' }],
            allSucceeded: false
          });
          await flushPromises();
        });
        await renderDrawer(['tool-b']);

        await act(async () => {
          batchB.resolve({ failures: [], allSucceeded: true });
          await flushPromises();
        });
        await renderDrawer([]);
      }

      // Drawer must stay open with failed item's reason, retry icon, and count=1.
      expect(onClose).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain('app:toolkit_update_failed');
      expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":1}');
      expect(getSubmitBtn().disabled).toBe(false);

      // Retrying sends ONLY the failed plugin ID and closes once fully succeeded.
      await act(async () => {
        getSubmitBtn().click();
        await flushPromises();
      });
      const expectedFailedId = order === 'b-fails-first' ? 'tool-b' : 'tool-a';
      expect(onBatchUpdate).toHaveBeenLastCalledWith([expectedFailedId]);
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
      container.innerHTML = '';
      root = createRoot(container);
    }
  });

  it('keeps drawer open when B is newly checked while A hangs, and ignores stale A resolution after close/reopen', async () => {
    const updatableTools = [
      { id: 'tool-a', name: 'Tool A', icon: '', version: '2.0.0', installed: true, update: true },
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const batchA = createDeferred<BatchUpdateResult>();
    const onClose = vi.fn();
    const onBatchUpdate = vi
      .fn<(toolIds: string[]) => Promise<BatchUpdateResult>>()
      .mockImplementationOnce(() => batchA.promise);

    const renderDrawer = async (busyIds: string[] = []) => {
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
              isBatchUpdating: busyIds.length > 0,
              singleUpdatingToolIds: new Set(busyIds)
            })
          )
        );
      });
    };

    const getSubmitBtn = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;

    await renderDrawer();

    // Submit A (hangs).
    let checkboxes = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    );
    await act(async () => {
      checkboxes[0].click();
    });
    await act(async () => {
      getSubmitBtn().click();
    });
    await renderDrawer(['tool-a']);

    // Check B without submitting, then close (via header icon button) and check B again in new session.
    checkboxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    await act(async () => {
      checkboxes[1].click();
    });
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":1}');

    // Click close button -> resets sessionId (simulating close/reopen on same instance).
    const closeBtn = document.querySelector<HTMLElement>('header > div > div:last-child');
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-check B in the reopened session without submitting.
    checkboxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    await act(async () => {
      checkboxes[1].click();
    });
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":1}');

    // Stale A succeeds -> MUST NOT close reopened drawer or clear B's checkbox!
    await act(async () => {
      batchA.resolve({ failures: [], allSucceeded: true });
      await flushPromises();
    });
    await renderDrawer([]);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":1}');
  });

  it('auto-closes drawer on clean full success control', async () => {
    const updatableTools = [
      { id: 'tool-a', name: 'Tool A', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const onClose = vi.fn();
    const onBatchUpdate = vi.fn().mockResolvedValue({ failures: [], allSucceeded: true });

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

    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => {
      checkbox.click();
    });
    const submitBtn = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    )!;
    await act(async () => {
      submitBtn.click();
      await flushPromises();
    });

    expect(onBatchUpdate).toHaveBeenCalledWith(['tool-a']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses a native focusable retry button that does not bubble to toggle row selection when retry fails again', async () => {
    const updatableTools = [
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true },
      { id: 'tool-c', name: 'Tool C', icon: '', version: '2.0.0', installed: true, update: true }
    ];
    const onBatchUpdate = vi
      .fn<(toolIds: string[]) => Promise<BatchUpdateResult>>()
      .mockResolvedValueOnce({
        failures: [{ toolId: 'tool-b', reason: 'First failure' }],
        allSucceeded: false
      })
      .mockResolvedValueOnce({
        failures: [{ toolId: 'tool-b', reason: 'Second failure' }],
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

    const getSubmitBtn = () =>
      Array.from(document.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('app:toolkit_update_selected')
      )!;

    // Select B and submit -> B fails, stays selected (count: 1).
    let checkboxes = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    );
    await act(async () => {
      checkboxes[0].click();
    });
    await act(async () => {
      getSubmitBtn().click();
      await flushPromises();
    });
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":1}');

    // Check C as well -> count: 2.
    checkboxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    await act(async () => {
      checkboxes[1].click();
    });
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":2}');

    // Retry button must be a native <button type="button">, stay focused with visible focus ring, and not uncheck B on click.
    const retryBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="app:toolkit_retry_update"]'
    );
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.type).toBe('button');

    retryBtn!.focus();
    expect(document.activeElement).toBe(retryBtn);
    const retryClasses = Array.from(retryBtn!.classList);
    const retryFocusVisibleRules = Array.from(document.styleSheets)
      .flatMap((sheet) => {
        try {
          return Array.from(sheet.cssRules);
        } catch {
          return [];
        }
      })
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule && 'style' in rule)
      .filter((rule) => {
        const selectors = rule.selectorText.split(',').map((selector) => selector.trim());
        return selectors.some((selector) =>
          retryClasses.some(
            (className) =>
              selector.includes(`.${className}:focus-visible`) ||
              selector.includes(`.${className}[data-focus-visible]`)
          )
        );
      });
    const hasVisibleFocusRing = retryFocusVisibleRules.some((rule) => {
      const css = rule.cssText;
      const hasSolidOutline = /\boutline\s*:\s*2px\s+solid\b/i.test(css);
      const hasPrimaryColor =
        /outline-color\s*:\s*var\(--chakra-colors-primary-600\)/i.test(css) ||
        /primary-600/i.test(css);
      const hasOutlineOffset = /\boutline-offset\s*:\s*2px\b/i.test(css);
      return (
        hasSolidOutline &&
        hasPrimaryColor &&
        hasOutlineOffset &&
        !/\boutline\s*:\s*none\b/i.test(css)
      );
    });
    expect(hasVisibleFocusRing).toBe(true);

    await act(async () => {
      retryBtn!.click();
      await flushPromises();
    });

    expect(onBatchUpdate).toHaveBeenCalledTimes(2);
    expect(onBatchUpdate).toHaveBeenLastCalledWith(['tool-b']);
    expect(getSubmitBtn().textContent).toBe('app:toolkit_update_selected:{"count":2}');
  });

  it('auto-closes empty drawer once an external busy tool finishes after drawer batch succeeded', async () => {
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
    const onBatchUpdate = vi.fn().mockResolvedValue({ failures: [], allSucceeded: true });

    const renderWith = async (updatableTools: (typeof toolA)[], busyIds: string[]) => {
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
              isBatchUpdating: busyIds.length > 0,
              singleUpdatingToolIds: new Set(busyIds)
            })
          )
        );
      });
    };

    // External A is in flight; drawer selects and submits B -> B succeeds, drawer stays open waiting for A.
    await renderWith([toolA, toolB], ['tool-a']);
    const checkboxes = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    );
    await act(async () => {
      checkboxes[1].click();
    });
    const submitBtn = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    )!;
    await act(async () => {
      submitBtn.click();
      await flushPromises();
    });
    expect(onBatchUpdate).toHaveBeenCalledWith(['tool-b']);
    expect(onClose).not.toHaveBeenCalled();

    // Still open while A remains updatable (even after A's lock clears).
    await renderWith([toolA], []);
    expect(onClose).not.toHaveBeenCalled();

    // Once A is also finished and updatableTools is empty, drawer auto-closes cleanly.
    await renderWith([], []);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the retry button mounted and focused while retry is pending, preventing duplicate submits and preserving focus on repeat failure', async () => {
    const updatableTools = [
      { id: 'tool-b', name: 'Tool B', icon: '', version: '2.0.0', installed: true, update: true }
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

    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const submitBtn = Array.from(document.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('app:toolkit_update_selected')
    )!;
    await act(async () => {
      checkbox.click();
    });
    await act(async () => {
      submitBtn.click();
      await flushPromises();
    });

    const retryBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="app:toolkit_retry_update"]'
    )!;
    expect(retryBtn).toBeTruthy();
    retryBtn.focus();
    expect(document.activeElement).toBe(retryBtn);

    // Trigger retry (stays pending): exact same button stays mounted and focused with aria-disabled="true".
    await act(async () => {
      retryBtn.click();
    });
    const retryBtnWhilePending = document.querySelector<HTMLButtonElement>(
      'button[aria-label="app:toolkit_retry_update"]'
    );
    expect(retryBtnWhilePending).toBe(retryBtn);
    expect(document.activeElement).toBe(retryBtn);
    expect(retryBtn.getAttribute('aria-disabled')).toBe('true');

    // Second click while pending must be ignored.
    await act(async () => {
      retryBtn.click();
    });
    expect(onBatchUpdate).toHaveBeenCalledTimes(2);

    // Resolve retry with another failure: focus stays on the same button and next click retries immediately.
    await act(async () => {
      retryDeferred.resolve({
        failures: [{ toolId: 'tool-b', reason: 'Second failure' }],
        allSucceeded: false
      });
      await flushPromises();
    });
    expect(document.activeElement).toBe(retryBtn);
    expect(retryBtn.getAttribute('aria-disabled')).toBe('false');

    await act(async () => {
      retryBtn.click();
      await flushPromises();
    });
    expect(onBatchUpdate).toHaveBeenCalledTimes(3);
    expect(onBatchUpdate).toHaveBeenLastCalledWith(['tool-b']);
  });
});
