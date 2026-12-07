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

describe('Markdown render mode formatting', () => {
  const source = String.raw`打开 C:\Users\Administrator\report.pdf`;

  beforeEach(() => {
    vi.mocked(mdTextFormat).mockClear();
  });

  it('流式分块渲染期间跳过整文 mdTextFormat', () => {
    renderToStaticMarkup(React.createElement(Markdown, { source, showAnimation: true }));

    expect(mdTextFormat).not.toHaveBeenCalled();
  });

  it('静态渲染执行一次 mdTextFormat 并原样保留路径反斜杠', () => {
    const rendered = renderToStaticMarkup(React.createElement(Markdown, { source }));

    expect(mdTextFormat).toHaveBeenCalledExactlyOnceWith(source);
    expect(rendered).toContain(source);
  });
});
