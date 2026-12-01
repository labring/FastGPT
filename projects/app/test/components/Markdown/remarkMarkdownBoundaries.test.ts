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

describe('Markdown CJK emphasis and safe single-dollar / paren math boundaries', () => {
  describe('CJK 强调与删除线边界（remark-cjk-friendly）', () => {
    it('中文全角标点紧贴加粗、斜体与删除线时正常解析，并禁止单波浪线数值区间误删', () => {
      const source =
        '这是**中文（English）**后文，以及*斜体。*接着~~删除（说明）~~继续；温度范围 10~20℃，湿度范围 30~40%。';
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).toContain('<strong>中文（English）</strong>后文');
      expect(staticHtml).toContain('<em>斜体。</em>接着');
      expect(staticHtml).toContain('<del>删除（说明）</del>继续');
      expect(staticHtml).toContain('温度范围 10~20℃，湿度范围 30~40%。');
      expect(staticHtml.match(/<del>/g)).toHaveLength(1);
    });
  });

  describe('单 $ 货币防误判与显式 \\(...\\) 公式（remarkSafeSingleDollarMath）', () => {
    it.each([
      '价格从 $10 涨到 $20，最高 $30。',
      '预算区间 $100-$200，或者成本$10，售价$20。',
      '请检查环境变量 $HOME 和 $PATH 配置。',
      '空白边界 $ 10 和 $ 20 以及 $ x + y $ 按 Pandoc 规则不触发公式。'
    ])('货币、环境变量与含边界空格的单 $ 不误判为 KaTeX 公式：%s', (source) => {
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).not.toContain('class="katex"');
      expect(staticHtml).toBe(`<p>${source}</p>`);
    });

    it('原生解析显式 \\(...\\) 行内公式（含紧邻数字、边界空格与 LaTeX 空格命令），静态与流式一致', () => {
      const source =
        '将数值 \\(x+1\\)100 次代入，且 \\( x + y \\)、\\(\\sin x + \\cos y\\)、\\(a + (b + c)\\) 与 \\(a \\\\ b\\) 均正常。';
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).not.toContain('katex-error');
      expect(staticHtml.match(/class="katex"/g)).toHaveLength(5);
      expect(staticHtml).toContain('100 次代入');
      expect(staticHtml).toContain('sin');
      expect(renderStatic(mdTextFormat('将数值 \\(x+1\\)100 次代入'))).toBe(
        renderStatic('将数值 \\(x+1\\)100 次代入')
      );
    });

    it('未闭合、转义、空内容或代码块中的 \\(...\\) 不误判为公式', () => {
      const cases = [
        '转义 \\\\(x+1\\) 保持普通文本',
        '未闭合 \\(x+1 回退普通文本',
        '空括号 \\(\\) 与 \\( \\) 不触发公式',
        '行内代码 `\\(x+1\\)` 与 `\\( x + y \\)` 保持原样',
        '```txt\n\\(x+1\\)\n```'
      ];

      for (const source of cases) {
        const html = renderStatic(source);
        expect(html).not.toContain('class="katex"');
      }

      // 未闭合的 `\\(` 遇换行立即回滚，不吞掉下一行的链接与独立公式
      const multiline = '开定界符写作 \\(\n示例：[文档](https://example.com) 和 \\(x\\)';
      const staticMultiline = renderStatic(multiline);
      const cachedMultiline = renderCached(multiline);
      expect(staticMultiline).toBe(cachedMultiline);
      expect(staticMultiline).not.toContain('katex-error');
      expect(staticMultiline).toContain(
        '<a href="https://example.com" rel="noopener noreferrer" target="_blank">文档</a>'
      );
      expect(staticMultiline.match(/class="katex"/g)).toHaveLength(1);
    });

    it('保留合法单 $ 行内公式、双 $$ 公式，且货币后同行公式可正常解析', () => {
      const inlineMathHtml = renderStatic('能量公式 $E=mc^2$ 与双美元 $$ x + y $$');
      expect(inlineMathHtml.match(/class="katex"/g)).toHaveLength(2);

      const mixedHtml = renderStatic('售价 $10，公式 $x+1$ 成立，块级 $$a^2 + b^2$$ 也正常。');
      expect(mixedHtml).toContain('售价 $10，公式 ');
      expect(mixedHtml.match(/class="katex"/g)).toHaveLength(2);
    });
  });

  describe('列表项内引用遵循标准 CommonMark 语义', () => {
    it('保留列表项内 > 开头（含数字前缀）的标准 blockquote 渲染', () => {
      const source = ['- > 2025 年销量同比上升。', '- > 25: 遵循标准 CommonMark 引用语义'].join(
        '\n'
      );
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml.match(/<blockquote>/g)).toHaveLength(2);
    });
  });
});
