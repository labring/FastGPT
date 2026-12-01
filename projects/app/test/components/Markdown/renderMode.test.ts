import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import Markdown from '@/components/Markdown';
import { mdTextFormat } from '@/components/Markdown/utils';

vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children)
}));

vi.mock('@/components/Markdown/components', () => ({ markdownComponents: {} }));

vi.mock('@/components/Markdown/utils', async (importOriginal) => {
  const utils = await importOriginal<typeof import('@/components/Markdown/utils')>();
  return { ...utils, mdTextFormat: vi.fn(utils.mdTextFormat) };
});

describe('Markdown source formatting by render mode', () => {
  const source = String.raw`Open D:\.cache\report.txt`;

  beforeEach(() => {
    vi.mocked(mdTextFormat).mockClear();
  });

  it('skips whole-message formatting while rendering animated blocks', () => {
    renderToStaticMarkup(React.createElement(Markdown, { source, showAnimation: true }));

    expect(mdTextFormat).not.toHaveBeenCalled();
  });

  it('formats the source for an initial static render', () => {
    const rendered = renderToStaticMarkup(React.createElement(Markdown, { source }));

    expect(mdTextFormat).toHaveBeenCalledExactlyOnceWith(source);
    expect(rendered).toContain(source);
  });
});
