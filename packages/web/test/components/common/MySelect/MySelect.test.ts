// @vitest-environment jsdom

import React, { act } from 'react';
import { ChakraProvider } from '@chakra-ui/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MySelect from '../../../../components/common/MySelect';

describe('MySelect scroll pagination and remote search behavior', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('delegates overflow scrolling to ScrollList and skips client filtering when onSearchChange is provided', async () => {
    const onSearchChange = vi.fn();
    const loadMore = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(MySelect, {
            isSearch: true,
            onSearchChange,
            scrollProps: { hasMore: true, loadMore },
            value: 't-1',
            list: [
              { label: 'Alpha Team', value: 't-1' },
              { label: 'Beta Team', value: 't-2' }
            ]
          })
        )
      );
    });

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.click();
    });

    const more = Array.from(document.body.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('request_more')
    );
    expect(more).toBeDefined();
    expect(window.getComputedStyle(more!.parentElement!.parentElement!).overflowY).toBe('auto');
    await act(async () => more!.click());
    expect(loadMore).toHaveBeenCalledOnce();

    const input = document.body.querySelector('input')!;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      valueSetter?.call(input, 'UnmatchedKeyword');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(onSearchChange).toHaveBeenCalledWith('UnmatchedKeyword');
    // 远程搜索开启时不做本地二次过滤，保留服务端当前返回项直到新分页结果到达
    expect(document.body.textContent).toContain('Alpha Team');
    expect(document.body.textContent).toContain('Beta Team');
  });
});
