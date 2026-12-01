import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it } from 'vitest';
import { CachedMarkdown } from '@/components/Markdown/stream/CachedMarkdown';
import { mdTextFormat } from '@/components/Markdown/utils';
import {
  markdownBaseRehypePlugins,
  markdownRemarkPlugins
} from '@/components/Markdown/utils/plugins';

const renderStatic = (source: string) =>
  renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: markdownRemarkPlugins,
        rehypePlugins: markdownBaseRehypePlugins
      },
      source
    )
  );

const renderCached = (source: string) =>
  renderToStaticMarkup(
    React.createElement(CachedMarkdown, {
      source,
      remarkPlugins: markdownRemarkPlugins,
      rehypePlugins: markdownBaseRehypePlugins
    })
  );

describe('remarkCjkAutolink', () => {
  it('在中文标点处截断裸链接且不插入多余空格，静态与流式缓存渲染一致', () => {
    const source = '请看（https://example.com/a.b），或访问https://b.com。下一句！';
    const staticHtml = renderStatic(source);
    const cachedHtml = renderCached(source);

    expect(staticHtml).toBe(cachedHtml);
    expect(staticHtml).toContain(
      '请看（<a href="https://example.com/a.b" rel="noopener noreferrer" target="_blank">https://example.com/a.b</a>），或访问<a href="https://b.com" rel="noopener noreferrer" target="_blank">https://b.com</a>。下一句！'
    );
  });

  it('保留路径中的合法中文字符，同时正确裁剪 CJK 标点前的尾随 ASCII 标点与括号', () => {
    const cases = [
      {
        input: '参考https://zh.wikipedia.org/wiki/中文，详情见后。',
        expectedHref: 'https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87',
        expectedLabel: 'https://zh.wikipedia.org/wiki/中文',
        expectedTail: '，详情见后。'
      },
      {
        input: '地址（https://example.com/a.）。',
        expectedHref: 'https://example.com/a',
        expectedLabel: 'https://example.com/a',
        expectedTail: '.）。'
      },
      {
        input: '函数（https://example.com/a(b)）与（https://example.com/c)）',
        expectedHref: 'https://example.com/a(b)',
        expectedLabel: 'https://example.com/a(b)',
        expectedTail: '）与（'
      }
    ];

    for (const item of cases) {
      const html = renderStatic(item.input);
      expect(html).toContain(
        `<a href="${item.expectedHref}" rel="noopener noreferrer" target="_blank">${item.expectedLabel}</a>${item.expectedTail}`
      );
    }

    const unbalancedHtml = renderStatic('（https://example.com/c)）');
    expect(unbalancedHtml).toContain(
      '<a href="https://example.com/c" rel="noopener noreferrer" target="_blank">https://example.com/c</a>)）'
    );
  });

  it('不吞掉中文标点后的加粗、行内代码、显式链接和知识库引用', () => {
    const richHtml = renderStatic(
      '请访问https://example.com，然后看**重点**、`code`、[文档](https://b.com)。'
    );
    expect(richHtml).toContain(
      '<a href="https://example.com" rel="noopener noreferrer" target="_blank">https://example.com</a>，然后看<strong>重点</strong>、<code>code</code>、<a href="https://b.com" rel="noopener noreferrer" target="_blank">文档</a>。'
    );

    const citeHtml = renderStatic(
      mdTextFormat('请访问https://example.com，参考[675934a198f46329dfc6d05a]。')
    );
    expect(citeHtml).toContain(
      '<a href="https://example.com" rel="noopener noreferrer" target="_blank">https://example.com</a>，参考<a href="CITE">675934a198f46329dfc6d05a</a>。'
    );
  });

  it('支持 www 裸链在全角标点场景下的正确切分，并避免裸前缀误转链接', () => {
    expect(renderStatic('www.example.com，你好')).toContain(
      '<a href="http://www.example.com" rel="noopener noreferrer" target="_blank">www.example.com</a>，你好'
    );
    expect(renderStatic('（www.example.com），你好')).toContain(
      '（<a href="http://www.example.com" rel="noopener noreferrer" target="_blank">www.example.com</a>），你好'
    );
    expect(renderStatic('www.，你好')).toBe('<p>www.，你好</p>');
    expect(renderStatic('https://。')).toBe('<p>https://。</p>');
    expect(renderStatic('https://example.com_bad，结束')).toBe(
      '<p>https://example.com_bad，结束</p>'
    );
  });

  it('不修改代码块、行内代码、显式链接与尖括号链接中的内容', () => {
    const inlineCodeHtml = renderStatic('`https://example.com，here。`');
    expect(inlineCodeHtml).toBe('<p><code>https://example.com，here。</code></p>');

    const codeBlockHtml = renderStatic('```txt\nhttps://example.com，here。\n```');
    expect(codeBlockHtml).toContain(
      '<code class="language-txt">https://example.com，here。\n</code>'
    );

    const explicitLinkHtml = renderStatic('[https://example.com，a](https://example.com，a)');
    expect(explicitLinkHtml).toContain('>https://example.com，a</a>');

    const angleLinkHtml = renderStatic('<https://example.com，a>');
    expect(angleLinkHtml).toContain('>https://example.com，a</a>');
  });

  it('保留 URL 路径内成对全角括号及其续段，同时准确切分外层括号与尾随中文说明', () => {
    const preservedCases = [
      {
        input: '文件：https://example.com/report（终稿）.pdf',
        expectedHref: 'https://example.com/report%EF%BC%88%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（终稿）.pdf',
        expectedTail: ''
      },
      {
        input: '请看（https://example.com/report（终稿）.pdf）。',
        expectedHref: 'https://example.com/report%EF%BC%88%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（终稿）.pdf',
        expectedTail: '）。'
      },
      {
        input: '文件：https://example.com/report（v1）（终稿）.pdf',
        expectedHref:
          'https://example.com/report%EF%BC%88v1%EF%BC%89%EF%BC%88%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（v1）（终稿）.pdf',
        expectedTail: ''
      },
      {
        input: '目录：https://example.com/文件夹（2025）/文档.pdf，请查收',
        expectedHref:
          'https://example.com/%E6%96%87%E4%BB%B6%E5%A4%B9%EF%BC%882025%EF%BC%89/%E6%96%87%E6%A1%A3.pdf',
        expectedLabel: 'https://example.com/文件夹（2025）/文档.pdf',
        expectedTail: '，请查收'
      },
      {
        input: '点号：https://example.com/report（v1.）.pdf',
        expectedHref: 'https://example.com/report%EF%BC%88v1.%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（v1.）.pdf',
        expectedTail: ''
      },
      {
        input: '锚点：https://example.com/doc（v1）#概述。',
        expectedHref: 'https://example.com/doc%EF%BC%88v1%EF%BC%89#%E6%A6%82%E8%BF%B0',
        expectedLabel: 'https://example.com/doc（v1）#概述',
        expectedTail: '。'
      },
      {
        input: '文件：https://example.com/report（修订—终稿）.pdf',
        expectedHref:
          'https://example.com/report%EF%BC%88%E4%BF%AE%E8%AE%A2%E2%80%94%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（修订—终稿）.pdf',
        expectedTail: ''
      },
      {
        input: '（www.example.com/report（修订—终稿）.pdf），你好',
        expectedHref:
          'http://www.example.com/report%EF%BC%88%E4%BF%AE%E8%AE%A2%E2%80%94%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'www.example.com/report（修订—终稿）.pdf',
        expectedTail: '），你好'
      },
      {
        input: '点号：https://example.com/report（甲.、乙）.pdf',
        expectedHref:
          'https://example.com/report%EF%BC%88%E7%94%B2.%E3%80%81%E4%B9%99%EF%BC%89.pdf',
        expectedLabel: 'https://example.com/report（甲.、乙）.pdf',
        expectedTail: ''
      },
      {
        input: '（www.example.com/report（终稿）.pdf），你好',
        expectedHref: 'http://www.example.com/report%EF%BC%88%E7%BB%88%E7%A8%BF%EF%BC%89.pdf',
        expectedLabel: 'www.example.com/report（终稿）.pdf',
        expectedTail: '），你好'
      }
    ];

    for (const item of preservedCases) {
      const staticHtml = renderStatic(item.input);
      const cachedHtml = renderCached(item.input);
      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).toContain(
        `<a href="${item.expectedHref}" rel="noopener noreferrer" target="_blank">${item.expectedLabel}</a>${item.expectedTail}`
      );
    }

    const splitCases = [
      {
        input: '访问https://fastgpt.cn（官网）了解更多',
        expectedUrl: 'https://fastgpt.cn',
        expectedTail: '（官网）了解更多'
      },
      {
        input: '访问https://fastgpt.cn/docs（见说明）',
        expectedUrl: 'https://fastgpt.cn/docs',
        expectedTail: '（见说明）'
      },
      {
        input: '访问https://fastgpt.cn/docs（见说明）。',
        expectedUrl: 'https://fastgpt.cn/docs',
        expectedTail: '（见说明）。'
      },
      {
        input: '访问https://fastgpt.cn/docs（见说明）.',
        expectedUrl: 'https://fastgpt.cn/docs',
        expectedTail: '（见说明）.'
      },
      {
        input: '访问https://fastgpt.cn/docs（见说明）了解更多',
        expectedUrl: 'https://fastgpt.cn/docs',
        expectedTail: '（见说明）了解更多'
      },
      {
        input: '访问https://fastgpt.cn/docs（见说明）.下一步',
        expectedUrl: 'https://fastgpt.cn/docs',
        expectedTail: '（见说明）.下一步'
      },
      {
        input: '访问https://fastgpt.cn/a.（见说明）。',
        expectedUrl: 'https://fastgpt.cn/a',
        expectedTail: '.（见说明）。'
      },
      {
        input: '文件：https://example.com/report（未闭合.pdf',
        expectedUrl: 'https://example.com/report',
        expectedTail: '（未闭合.pdf'
      }
    ];

    for (const item of splitCases) {
      const staticHtml = renderStatic(item.input);
      const cachedHtml = renderCached(item.input);
      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).toContain(
        `<a href="${item.expectedUrl}" rel="noopener noreferrer" target="_blank">${item.expectedUrl}</a>${item.expectedTail}`
      );
    }
  });
});
