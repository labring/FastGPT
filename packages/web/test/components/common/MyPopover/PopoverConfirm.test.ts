// @vitest-environment jsdom

import React, { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PopoverConfirm from '../../../../components/common/MyPopover/PopoverConfirm';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: {} })
}));

vi.mock('../../../../hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));

vi.mock('../../../../components/common/Icon', () => ({
  default: () => null
}));

describe('PopoverConfirm', () => {
  let root: Root;
  let container: HTMLDivElement;

  const render = async (props: Partial<ComponentProps<typeof PopoverConfirm>> = {}) => {
    const confirmProps: ComponentProps<typeof PopoverConfirm> = {
      content: 'Confirm delete?',
      type: 'delete',
      Trigger: React.createElement('button', { 'data-testid': 'trigger' }, 'Delete'),
      onConfirm: vi.fn(),
      ...props
    };
    await act(async () => {
      root.render(
        React.createElement(ChakraProvider, null, React.createElement(PopoverConfirm, confirmProps))
      );
    });
  };

  const buttonByText = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(text)
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('preserves default close behavior while pending when keepOpenWhileLoading is false', async () => {
    const deferred = Promise.withResolvers<void>();
    await render({ onConfirm: () => deferred.promise });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click()
    );
    const confirmBtn = buttonByText('common:Confirm')!;
    await act(async () => confirmBtn.click());

    expect(buttonByText('common:Cancel')?.disabled).toBe(false);
    await act(async () => {
      confirmBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.getAttribute('aria-expanded')
    ).toBe('false');
  });

  it('stays open and loading across blur, Escape, and cancel while confirming when keepOpenWhileLoading is enabled, then closes on resolve', async () => {
    const deferred = Promise.withResolvers<void>();
    await render({ onConfirm: () => deferred.promise, keepOpenWhileLoading: true });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click()
    );
    const dialog = () => container.querySelector<HTMLElement>('section[role="dialog"]');
    expect(dialog()).not.toBeNull();

    const confirmBtn = buttonByText('common:Confirm')!;
    await act(async () => confirmBtn.click());

    // Disabling the loading button triggers blur in real browsers; popover must remain open.
    await act(async () => {
      confirmBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).not.toBeNull();
    expect(confirmBtn.disabled).toBe(true);
    expect(buttonByText('common:Cancel')?.disabled).toBe(true);

    await act(async () => deferred.resolve());
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.getAttribute('aria-expanded')
    ).toBe('false');
  });

  it('stays open and allows retry or cancel when confirm rejects with keepOpenWhileLoading', async () => {
    const deferred = Promise.withResolvers<void>();
    await render({ onConfirm: () => deferred.promise, keepOpenWhileLoading: true });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!.click()
    );
    const confirmBtn = buttonByText('common:Confirm')!;
    await act(async () => confirmBtn.click());

    await act(async () => deferred.reject(new Error('network error')));
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.getAttribute('aria-expanded')
    ).toBe('true');
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => buttonByText('common:Cancel')!.click());
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.getAttribute('aria-expanded')
    ).toBe('false');
  });
});
