import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it } from 'vitest';
import { CachedMarkdown } from '@/components/Markdown/stream/CachedMarkdown';
import { escapeMarkdownInlineText } from '@fastgpt/global/common/string/markdown';
import { mdTextFormat } from '@/components/Markdown/utils';
import {
  markdownBaseRehypePlugins,
  markdownRemarkPlugins
} from '@/components/Markdown/utils/plugins';
import { rehypeSafeKatex } from '@/components/Markdown/utils/rehypeSafeKatex';

const decodeHtml = (html: string) =>
  html
    .replace(/<br\s*\/?>\n?/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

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

      // 单 `$` 紧邻行尾换行时应正常闭合，不被跨行限制误拒
      const lineEndMath = '公式 $x+1$\n下一行正文';
      const lineEndHtml = renderStatic(lineEndMath);
      expect(lineEndHtml).toBe(renderCached(lineEndMath));
      expect(lineEndHtml.match(/class="katex"/g)).toHaveLength(1);
      expect(lineEndHtml).toContain('<br/>');
      expect(lineEndHtml).toContain('下一行正文');

      // 双 `$$...$$` 仍支持多行公式
      const multilineDisplay = '$$\na +\nb\n$$';
      const multilineDisplayHtml = renderStatic(multilineDisplay);
      expect(multilineDisplayHtml).toBe(renderCached(multilineDisplay));
      expect(multilineDisplayHtml).not.toContain('katex-error');
      expect(multilineDisplayHtml.match(/class="katex"/g)).toHaveLength(1);
    });

    it('两段含单个 $ 的 JSON 跨行或同行拼接时均原样展示，不产生红色报错与实体泄露', () => {
      const jsonWithAmp =
        '{"code":200,"msg":"Operation successful.","data":{"mine":[{"familyName":"nesting-test$&","familyId":"123"}],"others":null}}';
      const jsonWithoutAmp =
        '{"code":200,"msg":"Operation successful.","data":{"mine":[{"familyName":"nesting-test$","familyId":"123"}],"others":null}}';

      const cases = [
        `${jsonWithAmp}\n${jsonWithAmp}`,
        `${jsonWithAmp}${jsonWithAmp}`,
        `${jsonWithoutAmp}\n${jsonWithoutAmp}`,
        `${jsonWithoutAmp}${jsonWithoutAmp}`
      ];

      for (const source of cases) {
        const staticHtml = renderStatic(source);
        const cachedHtml = renderCached(source);

        expect(staticHtml).toBe(cachedHtml);
        expect(staticHtml).not.toContain('katex-error');
        expect(staticHtml).not.toContain('class="katex"');
        expect(decodeHtml(staticHtml)).toBe(source);
      }

      // 跨行拼接应保留 <br/> 换行
      expect(renderStatic(`${jsonWithAmp}\n${jsonWithAmp}`)).toContain('<br/>');

      // Guide 等直接使用 rehypeSafeKatex 的入口表现一致
      const guideHtml = renderToStaticMarkup(
        React.createElement(
          ReactMarkdown,
          {
            remarkPlugins: markdownRemarkPlugins,
            rehypePlugins: [rehypeSafeKatex]
          },
          `${jsonWithAmp}${jsonWithAmp}`
        )
      );
      expect(guideHtml).not.toContain('katex-error');
      expect(decodeHtml(guideHtml)).toBe(`${jsonWithAmp}${jsonWithAmp}`);
    });

    it('单 $ 禁止跨行配对，不吞并下一行链接与合法公式', () => {
      const source = [
        '第一行未闭合 {"familyName":"nesting-test$&"}',
        '第二行包含 [文档](https://example.com) 与公式 $x+1$',
        '第三行含 $a$$\nb$ 同样不跨行'
      ].join('\n');
      const staticHtml = renderStatic(source);
      const cachedHtml = renderCached(source);

      expect(staticHtml).toBe(cachedHtml);
      expect(staticHtml).not.toContain('katex-error');
      expect(staticHtml).toContain(
        '<a href="https://example.com" rel="noopener noreferrer" target="_blank">文档</a>'
      );
      expect(staticHtml.match(/class="katex"/g)).toHaveLength(1);

      const multilineSingleDollar = '$a +\nb$';
      const multilineHtml = renderStatic(multilineSingleDollar);
      expect(multilineHtml).toBe(renderCached(multilineSingleDollar));
      expect(multilineHtml).not.toContain('class="katex"');
      expect(multilineHtml).toContain('<br/>');
      expect(decodeHtml(multilineHtml)).toBe(multilineSingleDollar);
    });

    it('隐式单 $ 公式语法错误降级为原始纯文本，显式定界符保留 katex-error 且不泄露转义实体', () => {
      const implicitInvalid = '前置 $\\frac{1}{$ 后置';
      const implicitHtml = renderStatic(implicitInvalid);
      expect(implicitHtml).toBe(renderCached(implicitInvalid));
      expect(implicitHtml).not.toContain('katex-error');
      expect(implicitHtml).not.toContain('class="katex"');
      expect(decodeHtml(implicitHtml)).toBe(implicitInvalid);

      const explicitParenInvalid = String.raw`显式括号 \(&"\) 测试`;
      const explicitParenHtml = renderStatic(explicitParenInvalid);
      expect(explicitParenHtml).toBe(renderCached(explicitParenInvalid));
      expect(explicitParenHtml).toContain('class="katex-error"');
      expect(explicitParenHtml).toContain('color:#cc0000');
      expect(explicitParenHtml).not.toContain('class="katex"');
      expect(decodeHtml(explicitParenHtml)).toBe('显式括号 &" 测试');

      const explicitDoubleDollarInvalid = '显式双美元 $$&"$$ 测试';
      const explicitDoubleDollarHtml = renderStatic(explicitDoubleDollarInvalid);
      expect(explicitDoubleDollarHtml).toBe(renderCached(explicitDoubleDollarInvalid));
      expect(explicitDoubleDollarHtml).toContain('class="katex-error"');
      expect(explicitDoubleDollarHtml).toContain('color:#cc0000');
      expect(explicitDoubleDollarHtml).not.toContain('class="katex"');
      expect(decodeHtml(explicitDoubleDollarHtml)).toBe('显式双美元 &" 测试');

      // 未知命令触发 ParseError：显式公式必须走 .katex-error 并保留完整花括号源码，隐式单 `$` 回退纯文本
      const explicitUnknownCases = [
        {
          source: String.raw`显式未知命令 \(\fracc{1}{2}\) 测试`,
          expectedText: String.raw`显式未知命令 \fracc{1}{2} 测试`
        },
        {
          source: String.raw`显式双美元 $$\fracc{1}{2}$$ 测试`,
          expectedText: String.raw`显式双美元 \fracc{1}{2} 测试`
        },
        {
          source: '```math\n\\fracc{1}{2}\n```',
          expectedText: String.raw`\fracc{1}{2}`
        }
      ];
      for (const { source, expectedText } of explicitUnknownCases) {
        const html = renderStatic(source);
        expect(html).toBe(renderCached(source));
        expect(html).toContain('class="katex-error"');
        expect(html).toContain('color:#cc0000');
        expect(html).not.toContain('class="katex"');
        expect(decodeHtml(html).trim()).toBe(expectedText);
      }

      const implicitUnknown = String.raw`隐式未知命令 $\fracc{1}{2}$ 测试`;
      const implicitUnknownHtml = renderStatic(implicitUnknown);
      expect(implicitUnknownHtml).toBe(renderCached(implicitUnknown));
      expect(implicitUnknownHtml).not.toContain('katex-error');
      expect(implicitUnknownHtml).not.toContain('class="katex"');
      expect(decodeHtml(implicitUnknownHtml)).toBe(implicitUnknown);

      // 降级为纯文本时，含 HTML 标签的片段仍以文本节点安全转义，不触发 XSS 注入
      const xssLikeSingleDollar = '{"a":"$&<script>alert(1)</script>","b":"$"}';
      const xssHtml = renderStatic(xssLikeSingleDollar);
      expect(xssHtml).toBe(renderCached(xssLikeSingleDollar));
      expect(xssHtml).not.toContain('<script');
      expect(xssHtml).not.toContain('katex-error');
      expect(decodeHtml(xssHtml)).toBe(xssLikeSingleDollar);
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

  describe('escapeMarkdownInlineText 纯文本渲染保护', () => {
    it('转义含 Markdown、公式、HTML 与裸链接标点的动态名称并在真实渲染器中还原原文', () => {
      const memberRaw = 'Alice *ops* [admin](https://evil.com) <tag>';
      const samples = [
        'Q4 *draft*',
        '[click](https://evil.com)',
        '![img](https://evil.com/x.png)',
        'https://evil.com/path',
        '访问www.evil.com',
        'user@example.com',
        'foo_bar_baz',
        '~~deleted~~',
        '`inline code`',
        '<b>bold</b> & <script>alert(1)</script> &copy;',
        '$x+1$ and $$y+2$$ and \\[z\\] and \\(w\\)',
        '[507f1f77bcf86cd799439011]',
        'col1 | col2',
        'C:\\Users\\Alice',
        '普通中文名称 v1.0-prod'
      ];
      for (const fmt of [
        (m: string, items: string[]) =>
          `成员「${m}」已离职：\n${items.map((n) => `【Agent】 ${n}`).join('\n')}`,
        (m: string, items: string[]) =>
          `Member "${m}" left:\n${items.map((n) => `[Agent] ${n}`).join('\n')}`
      ]) {
        const html = renderStatic(
          mdTextFormat(
            fmt(escapeMarkdownInlineText(memberRaw), samples.map(escapeMarkdownInlineText))
          )
        );
        const nonBasicTags = [...html.matchAll(/<\/?([a-z0-9]+)/gi)]
          .map((m) => m[1].toLowerCase())
          .filter((tag) => tag !== 'p' && tag !== 'br');
        expect(nonBasicTags).toEqual([]);
        expect(decodeHtml(html)).toBe(fmt(memberRaw, samples));
      }
    });
  });
});
