// @vitest-environment jsdom

import { ChakraProvider } from '@chakra-ui/react';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import Pagination from '../../../components/common/Pagination';

vi.mock('../../../hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('../../../components/common/Icon', () => ({ default: () => null }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

HTMLElement.prototype.scrollTo ??= () => {};

it('opens the page size menu with Enter and returns focus on Escape', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onPageSizeChange = vi.fn();
  const press = (key: string) =>
    act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      );
    });
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(Pagination, {
            pageNum: 2,
            pageSize: 20,
            total: 50,
            pageSizeOptions: [10, 20, 50],
            isLoading: false,
            onPageChange: vi.fn(),
            onPageSizeChange
          })
        )
      );
    });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    trigger.focus();
    await press('Enter');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('10'));
    await press('Escape');
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(onPageSizeChange).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
