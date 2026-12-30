// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MySelect from '../../../../components/common/MySelect';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;
HTMLElement.prototype.scrollTo ??= () => {};

afterEach(() => {
  document.body.replaceChildren();
});

describe('MySelect closed render', () => {
  it('does not render menu items before opening', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(MySelect, {
          list: [{ label: 'Deferred option', value: 'deferred' }],
          placeholder: 'Choose an option',
          onChange: () => undefined
        })
      )
    );

    expect(html).toContain('Choose an option');
    expect(html).not.toContain('Deferred option');
    expect(html).not.toContain('chakra-menu__menu-list');
  });

  it.each([false, true])(
    'keeps click propagation separate from cancellation (%s)',
    async (cancel) => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const parentOnClick = vi.fn();
      try {
        await act(async () => {
          root.render(
            React.createElement(
              ChakraProvider,
              null,
              React.createElement(
                'div',
                { onClick: parentOnClick },
                React.createElement(MySelect, {
                  list: [{ label: 'Option', value: 'option' }],
                  onClick: (event) => {
                    event.stopPropagation();
                    if (cancel) event.preventDefault();
                  }
                })
              )
            )
          );
        });
        const trigger = host.querySelector('button')!;
        await act(async () => trigger.click());
        expect(trigger.getAttribute('aria-expanded')).toBe(String(!cancel));
        expect(parentOnClick).not.toHaveBeenCalled();
      } finally {
        await act(async () => root.unmount());
      }
    }
  );

  it.each([
    ['ArrowDown', 'Alpha'],
    ['ArrowUp', 'Beta']
  ])('opens with %s and restores focus to the same trigger', async (key, label) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const customOnOpen = vi.fn();
    const customOnClose = vi.fn();
    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              list: [
                { label: 'Alpha', value: 'alpha' },
                { label: 'Beta', value: 'beta' }
              ],
              id: 'workflow-select-trigger',
              valueLabel: React.createElement('strong', null, 'Choose an option'),
              customOnOpen,
              customOnClose
            })
          )
        );
      });
      const trigger = host.querySelector('button')!;
      expect(trigger.id).toBe('workflow-select-trigger');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
      expect(trigger.querySelector('strong')?.textContent).toBe('Choose an option');
      expect(host.querySelector('[role="menu"]')).toBeNull();
      expect(addListener).not.toHaveBeenCalledWith('scroll', expect.any(Function), {
        passive: true
      });

      await act(async () => {
        trigger.focus();
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toBe(
        host.querySelector('[role="menu"]')
      );
      expect(customOnOpen).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(label));
      const popperScroll = addListener.mock.calls.filter(([name]) => name === 'scroll').at(-1);
      expect(popperScroll).toBeDefined();
      expect(removeListener).not.toHaveBeenCalledWith(...popperScroll!);

      await act(async () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(customOnClose).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(host.querySelector('[role="menu"]')).toBeNull());
      expect(removeListener).toHaveBeenCalledWith(...popperScroll!);
      expect(host.querySelector('button')).toBe(trigger);
      expect(document.activeElement).toBe(trigger);
    } finally {
      await act(async () => root.unmount());
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  it('keeps search open on input click and clears it after reopening', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(MySelect, {
            list: [{ label: 'Option', value: 'option' }],
            isSearch: true,
            onChange: () => undefined
          })
        )
      );
    });
    await act(async () => {
      host.querySelector('button')?.click();
    });
    const input = host.querySelector('input');
    expect(input).not.toBeNull();
    expect(input?.closest('button')).toBeNull();
    await act(async () => input?.click());
    expect(host.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setInputValue?.call(input, 'needle');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input?.value).toBe('needle');

    await act(async () => {
      host.querySelector('button')?.click();
    });
    await act(async () => {
      host.querySelector('button')?.click();
    });

    expect(host.querySelector('input')?.value).toBe('');
    root.unmount();
  });

  it('keeps composition in the search input and searches only when it ends', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onSearchChange = vi.fn();
    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              list: [{ label: 'Option', value: 'option' }],
              isSearch: true,
              onSearchChange
            })
          )
        );
      });
      const trigger = host.querySelector('button')!;
      await act(async () => trigger.click());
      const input = host.querySelector('input')!;
      expect(document.activeElement).toBe(input);
      await act(async () => {
        Simulate.compositionStart(input);
        input.value = 'zhong';
        Simulate.change(input);
      });
      expect(input.value).toBe('zhong');
      expect(onSearchChange).not.toHaveBeenCalled();

      for (const key of ['ArrowDown', 'Escape']) {
        const event = new KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          isComposing: true
        });
        await act(async () => input.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(input);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
      }
      await act(async () => {
        input.value = '中';
        Simulate.compositionEnd(input);
      });
      expect(onSearchChange).toHaveBeenCalledExactlyOnceWith('中');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows search input even when the selected value has a custom label', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(MySelect, {
            list: [{ label: 'Option', value: 'option' }],
            value: 'option',
            valueLabel: React.createElement('strong', null, 'Custom value'),
            isSearch: true,
            onChange: () => undefined
          })
        )
      );
    });
    await act(async () => {
      host.querySelector('button')?.click();
    });

    expect(host.querySelector('input')).not.toBeNull();
    root.unmount();
  });

  it('uses searchPlaceholder instead of selected label and clears search without closing menu', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              list: [
                { label: 'OpenAI', value: 1 },
                { label: 'Anthropic', value: 2 }
              ],
              value: 1,
              isSearch: true,
              searchPlaceholder: 'Search protocol',
              onChange: () => undefined
            })
          )
        );
      });

      const trigger = host.querySelector('button')!;
      await act(async () => trigger.click());

      const input = host.querySelector('input')!;
      expect(input.getAttribute('placeholder')).toBe('Search protocol');

      const setInputValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value'
      )?.set;
      await act(async () => {
        setInputValue?.call(input, 'Anth');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.textContent).toContain('Anthropic');
      expect(host.querySelectorAll('[role="menuitem"]')).toHaveLength(1);

      const clearBtn = host.querySelector('[role="menu"] [role="button"], [role="menu"] svg')
        ?.parentElement as HTMLElement | null;
      await act(async () => {
        clearBtn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        clearBtn?.click();
      });
      expect(input.value).toBe('');
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(host.querySelectorAll('[role="menuitem"]')).toHaveLength(2);

      // 模拟真实点击触发器：mousedown 阻止输入框提前失焦，避免 rAF 关闭后 click 又重新打开。
      const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      await act(async () => {
        trigger.dispatchEvent(mouseDownEvent);
        if (!mouseDownEvent.defaultPrevented) {
          input.blur();
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(mouseDownEvent.defaultPrevented).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      await act(async () => {
        trigger.click();
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps numeric zero searchable', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          null,
          React.createElement(MySelect, {
            list: [
              { label: 'Zero option', value: 0 },
              { label: 'Other option', value: 1 }
            ],
            isSearch: true,
            onChange: () => undefined
          })
        )
      );
    });
    await act(async () => {
      host.querySelector('button')?.click();
    });

    const input = host.querySelector('input');
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setInputValue?.call(input, '0');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(host.textContent).toContain('Zero option');
    expect(host.textContent).not.toContain('Other option');
    root.unmount();
  });

  it.each(['click', 'Enter', 'ArrowDown'])(
    'starts in the search field after opening with %s',
    async (openWith) => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const onChange = vi.fn();

      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              list: [
                { label: 'Alpha', value: 'alpha' },
                { label: 'Beta', value: 'beta' }
              ],
              isSearch: true,
              onChange
            })
          )
        );
      });
      const trigger = host.querySelector('button')!;
      try {
        await act(async () => {
          trigger.focus();
          if (openWith === 'click') {
            trigger.click();
          } else {
            trigger.dispatchEvent(
              new KeyboardEvent('keydown', { key: openWith, bubbles: true, cancelable: true })
            );
          }
        });
        // Chakra may schedule a second focus after the menu is painted.
        await act(async () => {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });
        });

        const input = host.querySelector('input')!;
        expect(document.activeElement).toBe(input);
        const setInputValue = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value'
        )!.set!;
        await act(async () => {
          setInputValue.call(input, 'Al');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const options = host.querySelectorAll('[role="menuitem"]');
        expect([...options].map((option) => option.textContent)).toEqual(['Alpha']);

        await act(async () => {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        });
        expect(document.activeElement).toBe(options[0]);

        await act(async () => {
          options[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(onChange).not.toHaveBeenCalled();
      } finally {
        await act(async () => root.unmount());
      }
    }
  );

  it('closes only after Tab settles outside, preserving focus through Chakra frames', async () => {
    vi.useRealTimers();
    const host = document.createElement('div');
    const outsideButton = document.createElement('button');
    outsideButton.textContent = 'outside';
    document.body.append(host, outsideButton);
    const root = createRoot(host);
    const customOnClose = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              list: [{ label: 'Option', value: 'option' }],
              isSearch: true,
              customOnClose,
              onChange: () => undefined
            })
          )
        );
      });
      const trigger = host.querySelector('button')!;
      await act(async () => trigger.click());
      const input = host.querySelector('input')!;
      expect(document.activeElement).toBe(input);
      const pendingOpenFrames = frames.splice(0);
      expect(pendingOpenFrames.length).toBeGreaterThan(0);

      await act(async () => {
        const tabEvent = new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true
        });
        input.dispatchEvent(tabEvent);
        expect(tabEvent.defaultPrevented).toBe(false);
        outsideButton.focus();
        expect(customOnClose).not.toHaveBeenCalled();
        pendingOpenFrames.forEach((callback) => callback(0));
        expect(document.activeElement).toBe(outsideButton);
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      await act(async () => {
        frames.splice(0).forEach((callback) => callback(0));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(customOnClose).toHaveBeenCalledOnce();
      await act(async () => {
        frames.splice(0).forEach((callback) => callback(0));
      });
      expect(document.activeElement).toBe(outsideButton);
    } finally {
      await act(async () => root.unmount());
      requestFrame.mockRestore();
    }
  });
});

describe('MySelect remote search', () => {
  it('keeps remote results and the menu while list loading, and resets search on close', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onSearchChange = vi.fn();
    const render = (isListLoading: boolean) =>
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(MySelect, {
          list: [{ label: 'Remote result', value: 'remote' }],
          isSearch: true,
          isListLoading,
          onSearchChange
        })
      );
    await act(async () => root.render(render(false)));
    await act(async () => host.querySelector('button')?.click());
    const input = host.querySelector('input');
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setInputValue?.call(input, 'different search');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onSearchChange).toHaveBeenLastCalledWith('different search');
    expect(host.textContent).toContain('Remote result');
    await act(async () => root.render(render(true)));
    expect(host.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
    await act(async () => host.querySelector('button')?.click());
    expect(onSearchChange).toHaveBeenLastCalledWith('');
    await act(async () => root.unmount());
  });
});

describe('MySelect trigger overflow tooltip', () => {
  it('restores pointer events and shows overflow tooltip only when truncated, staying passive when disabled', async () => {
    const longText = 'very-long-option-name-for-select-trigger-overflow';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const scrollWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === longText ? 260 : 80;
      });
    const clientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === longText ? 100 : 80;
      });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              value: 'long',
              list: [
                { label: longText, value: 'long' },
                { label: 'Short', value: 'short' }
              ]
            })
          )
        );
      });

      const hoverElement = async (el: HTMLElement) => {
        await act(async () => {
          el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };

      const trigger = host.querySelector<HTMLButtonElement>('button')!;
      const labelEl = Array.from(trigger.querySelectorAll<HTMLElement>('div')).find(
        (el) => el.textContent === longText && el.children.length === 0
      )!;
      expect(getComputedStyle(labelEl.parentElement!).pointerEvents).toBe('auto');

      await hoverElement(labelEl);
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe(longText);

      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              key: 'short-select',
              value: 'short',
              list: [
                { label: longText, value: 'long' },
                { label: 'Short', value: 'short' }
              ]
            })
          )
        );
      });
      const shortTrigger = host.querySelector<HTMLButtonElement>('button')!;
      const shortEl = Array.from(shortTrigger.querySelectorAll<HTMLElement>('div')).find(
        (el) => el.textContent === 'Short' && el.children.length === 0
      )!;
      await hoverElement(shortEl);
      expect(shortEl.getAttribute('aria-describedby')).toBeNull();
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              value: 'long',
              isDisabled: true,
              list: [{ label: longText, value: 'long' }]
            })
          )
        );
      });
      const disabledLabelEl = Array.from(host.querySelectorAll<HTMLElement>('button div')).find(
        (el) => el.textContent === longText && el.children.length === 0
      )!;
      expect(getComputedStyle(disabledLabelEl.parentElement!).pointerEvents).not.toBe('auto');
    } finally {
      await act(async () => root.unmount());
      scrollWidthSpy.mockRestore();
      clientWidthSpy.mockRestore();
    }
  });
});

describe('MySelect menu width', () => {
  it('allows the menu list to grow to content width while respecting trigger minWidth and viewport maxWidth', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.tagName === 'BUTTON' ? 92 : 0;
      });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              value: 'user',
              valueLabel: 'Custom user',
              list: [
                {
                  label: 'User',
                  value: 'user',
                  description: 'Strong constraints & cache hit first (recommended)'
                },
                {
                  label: 'System',
                  value: 'system',
                  description: 'Chat history continuity first'
                }
              ]
            })
          )
        );
      });

      const trigger = host.querySelector('button')!;
      const label = Array.from(trigger.querySelectorAll('div')).find(
        (el) => el.textContent === 'Custom user' && !el.childElementCount
      );
      expect(label).toBeDefined();
      expect(getComputedStyle(label!).textOverflow).not.toBe('ellipsis');
      await act(async () => trigger.click());

      const menuList = host.querySelector<HTMLElement>('[role="menu"]')!;
      const popperRoot = menuList.closest<HTMLElement>('[data-preserve-width="true"]')!;
      const menuStyles = getComputedStyle(menuList);

      expect(popperRoot.style.width).toBe('');
      expect(menuStyles.width).toBe('max-content');
      expect(menuStyles.minWidth).toBe('min(92px, calc(100vw - 24px))');
      expect(menuStyles.maxWidth).toBe('calc(100vw - 24px)');
    } finally {
      await act(async () => root.unmount());
      offsetWidthSpy.mockRestore();
    }
  });

  it('measures trigger width when opened via ref.focus() on first open', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const selectRef = React.createRef<HTMLSelectElement>();
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.tagName === 'BUTTON' ? 360 : 0;
      });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              ref: selectRef,
              placeholder: 'Select provider',
              list: [
                { label: 'OpenAI', value: 'openai' },
                { label: 'Anthropic', value: 'anthropic' }
              ]
            })
          )
        );
      });

      await act(async () => {
        selectRef.current?.focus();
      });

      const menuList = host.querySelector<HTMLElement>('[role="menu"]')!;
      const menuStyles = getComputedStyle(menuList);
      expect(menuStyles.minWidth).toBe('min(360px, calc(100vw - 24px))');
      expect(menuStyles.maxWidth).toBe('calc(100vw - 24px)');
    } finally {
      await act(async () => root.unmount());
      offsetWidthSpy.mockRestore();
    }
  });

  it('converts viewport maxWidth and clamps horizontal bounds across zoom, pan, resize, and transformed node ancestors', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const nodeLocalOffsetX = 110;
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.tagName === 'BUTTON' || this.classList.contains('react-flow__node')) return 240;
        if (this.classList.contains('react-flow__viewport')) return 1024;
        if (this.getAttribute('role') === 'menu' || this.hasAttribute('data-preserve-width')) {
          const viewport = host.querySelector<HTMLElement>('.react-flow__viewport');
          const scale = Number.parseFloat(
            (viewport?.style.transform ?? '').match(/scale\(([^,)]+)/)?.[1] ?? '1'
          );
          return Math.min(500, (window.innerWidth - 24) / scale);
        }
        return 0;
      });
    const makeRect = (left: number, top: number, width: number, height: number) => ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({})
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const viewport = host.querySelector<HTMLElement>('.react-flow__viewport');
        const transform = viewport?.style.transform ?? '';
        const tx = Number.parseFloat(transform.match(/translate\(([^,p]+)/)?.[1] ?? '0');
        const scale = Number.parseFloat(transform.match(/scale\(([^,)]+)/)?.[1] ?? '1');
        const nodeLeft = tx + nodeLocalOffsetX * scale;
        if (this.classList.contains('react-flow__viewport')) {
          return makeRect(tx, 50, 1024 * scale, 768 * scale);
        }
        if (this.classList.contains('react-flow__node')) {
          return makeRect(nodeLeft, 50 + 50 * scale, 240 * scale, 80 * scale);
        }
        if (this.tagName === 'BUTTON') {
          return makeRect(nodeLeft, 50 + 50 * scale, 240 * scale, 40 * scale);
        }
        if (this.getAttribute('role') === 'menu' || this.hasAttribute('data-preserve-width')) {
          const width = this.hasAttribute('data-preserve-width')
            ? Math.min(500, (window.innerWidth - 24) / scale)
            : 500;
          return makeRect(nodeLeft, 50 + 90 * scale, width * scale, 120 * scale);
        }
        return makeRect(0, 0, 0, 0);
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('react-flow__node')) return 80;
        if (this.tagName === 'BUTTON') return 40;
        if (this.classList.contains('react-flow__viewport')) return 768;
        return 120;
      });
    const originalGetComputedStyle = window.getComputedStyle;
    const computedStyleSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((el: Element, pseudo?: string | null) => {
        const style = originalGetComputedStyle.call(window, el, pseudo);
        const isNode = el instanceof HTMLElement && el.classList.contains('react-flow__node');
        const isViewport =
          el instanceof HTMLElement && el.classList.contains('react-flow__viewport');
        return new Proxy(style, {
          get: (target, prop) => {
            // jsdom 默认返回空串而非 'none'，会让 Popper 把普通祖先误判为 transform containing block。
            if (prop === 'transform') {
              if (isNode) return 'matrix(1, 0, 0, 1, 110, 50)';
              if (isViewport) return el.style.transform || 'none';
              return 'none';
            }
            if (prop === 'perspective' || prop === 'contain' || prop === 'filter') return 'none';
            if (prop === 'willChange') return 'auto';
            return Reflect.get(target, prop, target);
          }
        });
      });
    const offsetParentSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetParent', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-preserve-width') || this.tagName === 'BUTTON') {
          return host.querySelector<HTMLElement>('.react-flow__node');
        }
        return host.querySelector<HTMLElement>('.react-flow__viewport');
      });
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1024
    });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(
              'div',
              {
                className: 'react-flow__viewport',
                style: { transform: 'translate(34px, 50px) scale(2)' }
              },
              React.createElement(
                'div',
                {
                  className: 'react-flow__node',
                  style: { transform: `translate(${nodeLocalOffsetX}px, 50px)` }
                },
                React.createElement(MySelect, {
                  value: 'long',
                  list: [
                    {
                      label: 'Option',
                      value: 'long',
                      description: 'A'.repeat(60)
                    }
                  ]
                })
              )
            )
          )
        );
      });

      const trigger = host.querySelector('button')!;
      await act(async () => trigger.click());
      await act(async () => {
        await Promise.resolve();
      });

      const menuList = host.querySelector<HTMLElement>('[role="menu"]')!;
      const popperRoot = menuList.closest<HTMLElement>('[data-preserve-width="true"]')!;
      const getVisualBounds = (
        popperEl: HTMLElement,
        tx: number,
        scale: number,
        localWidth: number
      ) => {
        const match = popperEl.style.transform.match(/translate(?:3d)?\(([^,]+)px,/);
        const rawX = Number.parseFloat(match?.[1] ?? 'NaN');
        // Popper 在 flip 到 *-end 时会把 right 设为 0px，此时局部左边缘为 rawX - localWidth。
        const anchoredRight = popperEl.style.right === '0px' || popperEl.style.right === '0';
        const localX = anchoredRight ? rawX - localWidth : rawX;
        // 菜单相对独立平移的 .react-flow__node 定位，屏幕原点是 nodeLeft 而非 viewportLeft。
        const nodeLeft = tx + nodeLocalOffsetX * scale;
        const left = nodeLeft + localX * scale;
        return { left, right: left + localWidth * scale };
      };

      expect(getComputedStyle(menuList).maxWidth).toBe('500px');
      expect(getComputedStyle(menuList).minWidth).toBe('min(240px, 500px)');
      const boundsAt2x = await vi.waitFor(() => {
        const bounds = getVisualBounds(popperRoot, 34, 2, 500);
        expect(bounds.left).toBe(12);
        return bounds;
      });
      expect(boundsAt2x.left).toBe(12);
      expect(boundsAt2x.right).toBe(1012);

      const viewport = host.querySelector<HTMLElement>('.react-flow__viewport')!;
      await act(async () => {
        viewport.style.transform = 'translate(34px, 50px) scale(1)';
        await Promise.resolve();
      });

      expect(getComputedStyle(menuList).maxWidth).toBe('1000px');
      expect(getComputedStyle(menuList).minWidth).toBe('min(240px, 1000px)');

      await act(async () => {
        viewport.style.transform = 'translate(180px, 50px) scale(2)';
        Object.defineProperty(window, 'innerWidth', {
          configurable: true,
          writable: true,
          value: 900
        });
        window.dispatchEvent(new Event('resize'));
        await Promise.resolve();
      });

      expect(getComputedStyle(menuList).maxWidth).toBe('438px');
      expect(getComputedStyle(menuList).minWidth).toBe('min(240px, 438px)');
      const boundsAt900 = await vi.waitFor(() => {
        const bounds = getVisualBounds(popperRoot, 180, 2, 438);
        expect(bounds.left).toBe(12);
        return bounds;
      });
      expect(boundsAt900.left).toBe(12);
      expect(boundsAt900.right).toBe(888);
    } finally {
      await act(async () => root.unmount());
      offsetWidthSpy.mockRestore();
      rectSpy.mockRestore();
      offsetParentSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      computedStyleSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalInnerWidth
      });
    }
  });

  it('locks menu width to trigger width, applies custom menuMaxH, and truncates long options when matchTriggerWidth is enabled', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const longDescription =
      'useful for when you want to answer queries about ' + 'very-long-filename-'.repeat(20);
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.tagName === 'BUTTON' ? 480 : 0;
      });

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(MySelect, {
              isSearch: true,
              matchTriggerWidth: true,
              menuMaxH: '240px',
              value: 'ds-1',
              valueLabel: 'Selected Dataset',
              list: [
                {
                  label: 'Long Dataset Name',
                  description: longDescription,
                  value: 'ds-1'
                }
              ]
            })
          )
        );
      });

      const trigger = host.querySelector('button')!;
      expect(trigger.hasAttribute('matchTriggerWidth')).toBe(false);
      expect(trigger.hasAttribute('menuMaxH')).toBe(false);
      const label = Array.from(trigger.querySelectorAll('div')).find(
        (el) => el.textContent === 'Selected Dataset' && !el.childElementCount
      );
      expect(label).toBeDefined();
      expect(getComputedStyle(label!).textOverflow).toBe('ellipsis');

      await act(async () => trigger.click());

      const menuList = host.querySelector<HTMLElement>('[role="menu"]')!;
      const menuStyles = getComputedStyle(menuList);
      expect(menuStyles.width).toBe('480px');
      expect(menuStyles.minWidth).toBe('min(480px, calc(100vw - 24px))');
      expect(menuStyles.maxWidth).toBe('calc(100vw - 24px)');
      expect(menuStyles.maxHeight).toBe('240px');

      const descNode = Array.from(menuList.querySelectorAll<HTMLElement>('div')).find(
        (el) => el.textContent === longDescription
      );
      expect(descNode).toBeDefined();
      expect(getComputedStyle(descNode!).textOverflow).toBe('ellipsis');
    } finally {
      await act(async () => root.unmount());
      offsetWidthSpy.mockRestore();
    }
  });
});
