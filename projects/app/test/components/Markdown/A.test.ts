import React, { Suspense, act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isPc: true,
  getQuoteData: vi.fn(),
  getExternalQuoteChunks: vi.fn()
}));

import A from '@/components/Markdown/components/A';
import Markdown from '@/components/Markdown';
import { CachedMarkdown } from '@/components/Markdown/stream/CachedMarkdown';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (str: string) => str
  })
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name?: string }) =>
    React.createElement('span', { 'data-testid': 'my-icon', 'data-icon-name': name })
}));

vi.mock('next/dynamic', async () => {
  const { lazy } = await import('react');
  return { default: (loader: Parameters<typeof lazy>[0]) => lazy(loader) };
});

vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: mocks.isPc })
}));

vi.mock('@/web/core/dataset/api/data', () => ({
  getQuoteData: mocks.getQuoteData
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getExternalQuoteChunks: mocks.getExternalQuoteChunks
}));

describe('Markdown A component', () => {
  afterEach(() => {
    mocks.isPc = true;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('should render safe link as anchor tag', () => {
    const html = renderToStaticMarkup(
      React.createElement(A, { href: 'https://fastgpt.io' } as any, 'FastGPT')
    );

    expect(html).toContain('<a');
    expect(html).toContain('href="https://fastgpt.io"');
    expect(html).toContain('FastGPT');
  });

  it('should render relative and mailto links safely', () => {
    const relativeHtml = renderToStaticMarkup(
      React.createElement(A, { href: '/chat/detail' } as any, 'Chat')
    );
    expect(relativeHtml).toContain('<a');
    expect(relativeHtml).toContain('href="/chat/detail"');

    const mailtoHtml = renderToStaticMarkup(
      React.createElement(A, { href: 'mailto:support@fastgpt.io' } as any, 'Email')
    );
    expect(mailtoHtml).toContain('<a');
    expect(mailtoHtml).toContain('href="mailto:support@fastgpt.io"');
  });

  it('should block javascript: and render as span instead of link', () => {
    const html = renderToStaticMarkup(
      React.createElement(A, { href: 'javascript:alert(1)' } as any, 'Malicious')
    );

    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
    expect(html).toContain('<span');
    expect(html).toContain('Malicious');
  });

  it('should block vbscript: and data: links', () => {
    const vbHtml = renderToStaticMarkup(
      React.createElement(A, { href: 'vbscript:alert(1)' } as any, 'VBS')
    );
    expect(vbHtml).not.toContain('<a');
    expect(vbHtml).toContain('<span');

    const dataHtml = renderToStaticMarkup(
      React.createElement(A, { href: 'data:text/html,<script>alert(1)</script>' } as any, 'Data')
    );
    expect(dataHtml).not.toContain('<a');
    expect(dataHtml).toContain('<span');
  });

  it('should sanitize links in CachedMarkdown', () => {
    const components = {
      a: A
    };

    const safeSource = '[Safe](https://example.com)';
    const safeHtml = renderToStaticMarkup(
      React.createElement(CachedMarkdown, {
        source: safeSource,
        components: components as any
      })
    );
    expect(safeHtml).toContain('<a');
    expect(safeHtml).toContain('href="https://example.com"');

    const unsafeSource = '[Unsafe](javascript:alert(1))';
    const unsafeHtml = renderToStaticMarkup(
      React.createElement(CachedMarkdown, {
        source: unsafeSource,
        components: components as any
      })
    );
    expect(unsafeHtml).not.toContain('<a');
    expect(unsafeHtml).not.toContain('javascript:alert(1)');
    expect(unsafeHtml).toContain('<span');
    expect(unsafeHtml).toContain('Unsafe');
  });

  it('should keep links with non-UTF-8 percent-escapes clickable in CachedMarkdown', () => {
    // GBK 编码的查询参数，decodeURIComponent 无法解码，但链接本身合法
    const html = renderToStaticMarkup(
      React.createElement(CachedMarkdown, {
        source: '[搜索](https://www.baidu.com/s?wd=%D6%D0%CE%C4&ie=gbk)',
        components: { a: A } as any
      })
    );
    expect(html).toContain('<a');
    expect(html).toContain('href="https://www.baidu.com/s?wd=%D6%D0%CE%C4&amp;ie=gbk"');
  });

  it('renders inline citation button case-insensitively and blocks uncited IDs', async () => {
    const lowerId = '507f1f77bcf86cd799439011';
    const upperId = lowerId.toUpperCase();
    const uncitedId = '507f1f77bcf86cd799439099';

    // 直接渲染 A 与经 CachedMarkdown 渲染，覆盖大写/混合大小写 ID 与未引用 ID 过滤。
    const directUpperProps: Parameters<typeof A>[0] = {
      href: 'CITE',
      allowedCitationIds: new Set([lowerId]),
      showAnimation: false,
      children: upperId
    };
    const directUpperHtml = renderToStaticMarkup(React.createElement(A, directUpperProps));
    expect(directUpperHtml).toContain('aria-label="common:chat.quote_detail_title"');
    const directUncitedProps: Parameters<typeof A>[0] = {
      href: 'CITE',
      allowedCitationIds: new Set([lowerId]),
      showAnimation: false,
      children: uncitedId
    };
    const directUncitedHtml = renderToStaticMarkup(React.createElement(A, directUncitedProps));
    expect(directUncitedHtml).toBe('');

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.test/chat' });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderMarkdown = async (source: string, allowedCitationIds: Set<string>) => {
      await act(async () => {
        root.render(
          React.createElement(
            Suspense,
            { fallback: 'loading' },
            React.createElement(Markdown, { source, allowedCitationIds })
          )
        );
      });
      await act(async () => vi.dynamicImportSettled());
    };

    await renderMarkdown(
      `正文[${upperId}](CITE) 与 [507f1f77BCF86cd799439011](QUOTE) 忽略[${uncitedId}](CITE)`,
      new Set([lowerId])
    );
    expect(
      container.querySelectorAll('button[aria-label="common:chat.quote_detail_title"]')
    ).toHaveLength(2);

    // 外部直接传大写白名单时，Markdown 会先归一化并在正文小写标记时放行。
    await renderMarkdown(`正文[${lowerId}](CITE)`, new Set([upperId]));
    expect(
      container.querySelectorAll('button[aria-label="common:chat.quote_detail_title"]')
    ).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });

  it('forwards canonical lowercase quoteId when clicking an uppercase inline citation button', async () => {
    const lowerId = '507f1f77bcf86cd799439011';
    const upperId = lowerId.toUpperCase();
    const onOpenCiteModal = vi.fn();
    mocks.isPc = false;

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.test/chat' });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(
          Suspense,
          { fallback: 'loading' },
          React.createElement(Markdown, {
            source: `参考[${upperId}](CITE)`,
            allowedCitationIds: new Set([lowerId]),
            onOpenCiteModal
          })
        )
      );
    });
    await act(async () => vi.dynamicImportSettled());

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="common:chat.quote_detail_title"]'
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button?.click();
    });

    expect(onOpenCiteModal).toHaveBeenCalledWith({
      quoteId: lowerId,
      singleQuote: true
    });

    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });

  it('renders common/linkBlue icon in CiteLink popover when link collection source fields are stripped', async () => {
    const quoteId = '507f1f77bcf86cd799439011';
    mocks.isPc = true;
    mocks.getQuoteData.mockResolvedValueOnce({
      q: 'Cited paragraph',
      a: '',
      collection: {
        _id: '68ad85a7463006c963799a06',
        datasetId: '68ad85a7463006c963799a09',
        name: 'Product Overview',
        type: DatasetCollectionTypeEnum.link
      }
    });

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.test/chat' });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(
            Suspense,
            { fallback: 'loading' },
            React.createElement(Markdown, {
              source: `参考[${quoteId}](CITE)`,
              allowedCitationIds: new Set([quoteId])
            })
          )
        );
      });
      await act(async () => vi.dynamicImportSettled());

      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="common:chat.quote_detail_title"]'
      );
      expect(button).not.toBeNull();

      await act(async () => {
        button?.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
        button?.dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: false }));
      });

      await vi.waitFor(() => {
        expect(mocks.getQuoteData).toHaveBeenCalledWith({ id: quoteId });
        expect(container.querySelector('[data-icon-name="common/linkBlue"]')).not.toBeNull();
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
    }
  });

  it('loads external cite chunk on demand via getExternalQuoteChunks and shows unsupported tip with zero calls when unsupported', async () => {
    const supportedId = 'ext-12345678-0000000000000001';
    const unsupportedId = 'ext-12345678-0000000000000002';
    mocks.isPc = true;
    mocks.getExternalQuoteChunks.mockResolvedValueOnce({
      items: [
        {
          quoteId: supportedId,
          status: 'ok',
          q: 'Live Dify chunk content'
        }
      ]
    });

    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://fastgpt.test/chat' });
    vi.stubGlobal('React', React);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const externalQuoteMap = new Map([
      [
        supportedId,
        {
          id: supportedId,
          sourceName: 'Dify.pdf',
          datasetId: 'ds-1',
          collectionId: 'external:ds-1:doc-1',
          canReadExternalChunk: true
        }
      ],
      [
        unsupportedId,
        {
          id: unsupportedId,
          sourceName: 'Custom.txt',
          datasetId: 'ds-2',
          collectionId: 'external:ds-2:doc-2',
          canReadExternalChunk: false
        }
      ]
    ]);

    try {
      await act(async () => {
        root.render(
          React.createElement(
            Suspense,
            { fallback: 'loading' },
            React.createElement(Markdown, {
              source: `A[${supportedId}](CITE) B[${unsupportedId}](CITE)`,
              allowedCitationIds: new Set([supportedId, unsupportedId]),
              externalQuoteMap,
              chatAuthData: {
                appId: '68ad85a7463006c963799a01',
                chatId: 'chat-1',
                chatItemDataId: 'item-1'
              }
            })
          )
        );
      });
      await act(async () => vi.dynamicImportSettled());

      const buttons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-label="common:chat.quote_detail_title"]'
        )
      );
      expect(buttons).toHaveLength(2);

      // Hover unsupported external cite -> 0 network calls, shows unsupported tip
      await act(async () => {
        buttons[1].dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
        buttons[1].dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: false }));
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain('chat:external_chunk_read_unsupported');
      });
      expect(mocks.getQuoteData).not.toHaveBeenCalled();
      expect(mocks.getExternalQuoteChunks).not.toHaveBeenCalled();

      // Hover supported external cite -> calls getExternalQuoteChunks once, renders live chunk
      await act(async () => {
        buttons[0].dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
        buttons[0].dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: false }));
      });
      await vi.waitFor(() => {
        expect(mocks.getExternalQuoteChunks).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain('Live Dify chunk content');
      });
      expect(mocks.getQuoteData).not.toHaveBeenCalled();

      // 缺少 chatAuthData 时不渲染空白面板，而是给出不可用提示且不发起网络请求
      await act(async () => {
        root.render(
          React.createElement(
            Suspense,
            { fallback: 'loading' },
            React.createElement(Markdown, {
              source: `NoAuth[${supportedId}](CITE)`,
              allowedCitationIds: new Set([supportedId]),
              externalQuoteMap
            })
          )
        );
      });
      await act(async () => vi.dynamicImportSettled());
      const noAuthBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="common:chat.quote_detail_title"]'
      );
      await act(async () => {
        noAuthBtn?.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
        noAuthBtn?.dispatchEvent(new dom.window.MouseEvent('mouseenter', { bubbles: false }));
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain('chat:external_chunk_unavailable');
      });
      expect(mocks.getExternalQuoteChunks).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
    }
  });
});
