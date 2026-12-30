// @vitest-environment jsdom
import { ChakraProvider } from '@chakra-ui/react';
import MultipleRowSelect from '@fastgpt/web/components/common/MySelect/MultipleRowSelect';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import DeprecationTag from '@/components/core/ai/DeprecationTag';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string, params?: { date?: string }) => params?.date ?? key })
}));

describe('DeprecationTag', () => {
  it('renders the default-size warning without caller configuration', () => {
    expect(renderToStaticMarkup(React.createElement(DeprecationTag))).toContain(
      'common:model.upcoming_deprecation'
    );
  });

  it('shows the retirement day on arrow-key focus without selecting the model', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSelect = vi.fn();
    const selector = React.createElement(MultipleRowSelect, {
      list: [
        {
          value: 'scheduled',
          label: React.createElement(DeprecationTag, {
            plannedDeprecationAt: new Date('2099-03-30T16:00:00Z')
          })
        },
        { value: 'legacy', label: React.createElement(DeprecationTag) }
      ],
      onSelect
    });
    try {
      await act(async () => root.render(React.createElement(ChakraProvider, null, selector)));
      await act(async () => host.querySelector('button')?.click());
      const menu = host.querySelector('[role="menu"]')!;
      const [scheduled, legacy] = menu.querySelectorAll('[role="menuitem"]');
      const advance = () =>
        act(async () => {
          menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        });

      await advance();
      expect(document.activeElement).toBe(scheduled);
      const day = scheduled.querySelector('time');
      expect(day?.textContent).toBe('2099-03-31');
      expect(getComputedStyle(day!).display).not.toBe('none');
      expect(getComputedStyle(day!).visibility).toBe('visible');

      await advance();
      expect(document.activeElement).toBe(legacy);
      expect(legacy.querySelector('time')).toBeNull();
      const warning = legacy.querySelector('span')!;
      expect(warning.textContent).toBe('common:model.upcoming_deprecation');
      expect(getComputedStyle(warning).visibility).toBe('visible');
      expect(getComputedStyle(day!).visibility).toBe('hidden');
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
