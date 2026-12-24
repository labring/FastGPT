// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { useStaticVirtualList } from '../../hooks/useVirtualList';

vi.mock('ahooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ahooks')>()),
  useSize: () => ({ height: 60, width: 100 })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@chakra-ui/react', () => ({
  Box: React.forwardRef<HTMLDivElement, React.PropsWithChildren<Record<string, unknown>>>(
    function MockBox({ children, ...props }, ref) {
      return React.createElement('div', { ...props, ref }, children);
    }
  )
}));

const StaticHarness = ({ data, visible = true }: { data: number[]; visible?: boolean }) => {
  const { containerRef, virtualDataList, topPlaceholderHeight, bottomPlaceholderHeight } =
    useStaticVirtualList({ data, itemHeight: 20, overscan: 2 });

  if (!visible) return null;

  return React.createElement(
    'div',
    { ref: containerRef, 'data-testid': 'static-list' },
    React.createElement('div', {
      'data-testid': 'top-placeholder',
      'data-height': topPlaceholderHeight
    }),
    ...virtualDataList.map(({ data: item, index }) =>
      React.createElement('div', { key: index, 'data-index': index, 'data-value': item }, item)
    ),
    React.createElement('div', {
      'data-testid': 'bottom-placeholder',
      'data-height': bottomPlaceholderHeight
    })
  );
};

const createTestRoot = () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return { host, root: createRoot(host) };
};

describe('useStaticVirtualList', () => {
  it('keeps virtual indices and spacers in sync while scrolling', async () => {
    const { host, root } = createTestRoot();
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight'
    );
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 0;

    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.dataset.testid === 'static-list' ? 60 : 0;
      }
    });
    window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      const id = ++nextFrameId;
      frameCallbacks.set(id, callback);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      frameCallbacks.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushFrames = () => {
      const callbacks = [...frameCallbacks.values()];
      frameCallbacks.clear();
      callbacks.forEach((callback) => callback(0));
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(StaticHarness, {
            data: Array.from({ length: 100 }, (_, index) => index)
          })
        );
        await Promise.resolve();
      });

      const container = host.querySelector<HTMLElement>('[data-testid="static-list"]');
      expect(container).not.toBeNull();
      expect(host.querySelectorAll('[data-index]')).toHaveLength(5);
      expect(
        host.querySelector('[data-testid="top-placeholder"]')?.getAttribute('data-height')
      ).toBe('0');
      expect(
        host.querySelector('[data-testid="bottom-placeholder"]')?.getAttribute('data-height')
      ).toBe('1900');
      if (!container) return;

      await act(async () => {
        container.scrollTop = 500;
        container.dispatchEvent(new Event('scroll'));
        flushFrames();
        await Promise.resolve();
      });

      expect(host.querySelector('[data-index="23"]')?.getAttribute('data-value')).toBe('23');
      expect(host.querySelector('[data-index="29"]')?.getAttribute('data-value')).toBe('29');
      expect(host.querySelectorAll('[data-index]')).toHaveLength(7);
      expect(
        host.querySelector('[data-testid="top-placeholder"]')?.getAttribute('data-height')
      ).toBe('460');
      expect(
        host.querySelector('[data-testid="bottom-placeholder"]')?.getAttribute('data-height')
      ).toBe('1400');
    } finally {
      await act(async () => root.unmount());
      host.remove();
      frameCallbacks.clear();
      window.requestAnimationFrame = originalRequestAnimationFrame;
      window.cancelAnimationFrame = originalCancelAnimationFrame;
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
      }
    }
  });
});
