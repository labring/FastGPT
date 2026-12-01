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

describe('Markdown CJK emphasis, safe single-dollar math, and list comparison boundaries', () => {
  describe('CJK 强调与删除线边界（remark-cjk-friendly）', () => {
    it('中文全角标点紧贴加粗、斜体与删除线时正常解析，静态与流式一致', () => {
      const source =
        '这是**中文（English）**后文，以及*斜体。*接着~~删除（说明）~~继续，而 10~20 不误删。';
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).toContain('<strong>中文（English）</strong>后文');
      expect(staticHtml).toContain('<em>斜体。</em>接着');
      expect(staticHtml).toContain('<del>删除（说明）</del>继续');
      expect(staticHtml).toContain('10~20 不误删');
    });
  });

  describe('单 $ 货币防误判（remarkSafeSingleDollarMath）', () => {
    it.each([
      '价格从 $10 涨到 $20，最高 $30。',
      '预算区间 $100-$200，或者成本$10，售价$20。',
      '请检查环境变量 $HOME 和 $PATH 配置。',
      '空白边界 $ 10 和 $ 20 不应触发公式。'
    ])('货币与环境变量不误判为 KaTeX 公式：%s', (source) => {
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).not.toContain('class="katex"');
      expect(staticHtml).toBe(`<p>${source}</p>`);
    });

    it('保留合法单 $ 行内公式、双 $$ 公式，且货币后同行公式可正常解析', () => {
      const inlineMathHtml = renderStatic(
        '能量公式 $E=mc^2$ 与带空格括号公式 ' + mdTextFormat('\\( x + y \\)')
      );
      expect(inlineMathHtml.match(/class="katex"/g)).toHaveLength(2);

      const mixedHtml = renderStatic('售价 $10，公式 $x+1$ 成立，块级 $$a^2 + b^2$$ 也正常。');
      expect(mixedHtml).toContain('售价 $10，公式 ');
      expect(mixedHtml.match(/class="katex"/g)).toHaveLength(2);
    });
  });

  describe('列表项数值比较符（remarkListComparisonOperator）', () => {
    it('将列表项首位数值比较符还原为文本并保留行内语法与子列表，静态与流式一致', () => {
      const source = [
        '- > 25: 偏贵，参考 https://example.com，详情',
        '- >= 100: **高档**',
        '1. > $100 或 ¥200',
        '2. > -5℃',
        '   - > 50%: 嵌套项'
      ].join('\n');

      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).not.toContain('<blockquote>');
      expect(staticHtml).toContain('&gt; 25: 偏贵，参考 <a href="https://example.com"');
      expect(staticHtml).toContain('&gt;= 100: <strong>高档</strong>');
      expect(staticHtml).toContain('&gt; $100 或 ¥200');
      expect(staticHtml).toContain('&gt; -5℃');
      expect(staticHtml).toContain('&gt; 50%: 嵌套项');
    });

    it('不误伤普通文本引用、多行引用、列表外引用与代码块', () => {
      const source = [
        '- > 这是列表内普通引用',
        '- > 2025 年数据：\n  > 同比增长 30%',
        '',
        '> 25 是列表外独立引用',
        '',
        '```txt',
        '- > 25',
        '```'
      ].join('\n');

      const html = renderStatic(source);

      expect(html.match(/<blockquote>/g)).toHaveLength(3);
      expect(html).toContain('<code class="language-txt">- &gt; 25\n</code>');
    });
  });
});
