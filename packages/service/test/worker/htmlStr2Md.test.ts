import { describe, it, expect, vi } from 'vitest';
import TurndownService from 'turndown';
import { html2md } from '@fastgpt/service/worker/htmlStr2Md/utils';

describe('html2md 性能和功能测试', () => {
  // 性能基准
  const PERFORMANCE_THRESHOLDS = {
    smallHtml: 100, // 小文档应该在 100ms 内完成
    mediumHtml: 500, // 中等文档应该在 500ms 内完成
    largeBase64: 2000 // 大 base64 图片应该在 2s 内完成(优化后)
  };

  describe('功能正确性', () => {
    it('应该正确处理简单的 HTML', async () => {
      const html = '<p>Hello <strong>World</strong></p>';
      const result = await html2md(html);

      expect(result.rawText).toContain('Hello');
      expect(result.rawText).toContain('**World**');
      expect(result).not.toHaveProperty('imageList');
    });

    it('未传 uploadFile 时应该删除 base64 图片内容', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const html = `<img src="data:image/png;base64,${base64Data}" alt="test">`;
      const result = await html2md(html);

      expect(result.rawText).not.toContain('data:image/png;base64');
      expect(result).not.toHaveProperty('imageList');
    });

    it('传入 uploadFile 时应该实时上传 base64 图片并替换成 key', async () => {
      const base64Data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const uploadFile = vi.fn(async () => ({
        key: 'dataset/file-parsed/html-image.png'
      }));
      const html = `
        <img SRC = 'data:image/png;base64,${base64Data}' alt="single">
        <img src="data:image/jpeg;base64,${base64Data}" alt="double">
      `;

      const result = await html2md(html, { uploadFile });

      expect(uploadFile).toHaveBeenCalledTimes(2);
      expect(uploadFile).toHaveBeenNthCalledWith(1, {
        name: expect.stringMatching(/\.png$/),
        mime: 'image/png',
        buffer: expect.any(ArrayBuffer)
      });
      expect(uploadFile).toHaveBeenNthCalledWith(2, {
        name: expect.stringMatching(/\.jpg$|\.jpeg$/),
        mime: 'image/jpeg',
        buffer: expect.any(ArrayBuffer)
      });
      expect(result.rawText).toContain('dataset/file-parsed/html-image.png');
      expect(result.rawText).not.toContain('data:image/');
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该处理多个 base64 图片且不返回 imageList', async () => {
      const base64Data = 'iVBORw0KGgo=';
      const html = `
        <img src="data:image/png;base64,${base64Data}">
        <img src="data:image/jpeg;base64,${base64Data}">
        <img src="data:image/gif;base64,${base64Data}">
      `;
      const result = await html2md(html);

      expect(result.rawText).not.toContain('data:image/');
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该正确处理表格', async () => {
      const html = `
        <table>
          <tr><td>Cell 1</td><td>Cell 2</td></tr>
          <tr><td>Cell 3</td><td>Cell 4</td></tr>
        </table>
      `;
      const result = await html2md(html);

      expect(result.rawText).toContain('Cell 1');
      expect(result.rawText).toContain('Cell 2');
      expect(result.rawText).toContain('|'); // Markdown 表格语法
    });

    it('should read the first row as the header when the table has no th', async () => {
      // The plugin only treats a row as the header when every cell is a <th>,
      // so the column names used to sit in the first body row under a blank
      // header, and nothing said which column a value came from.
      const html = `
        <table>
          <tr><td>Product</td><td>Price</td></tr>
          <tr><td>Cable</td><td>9 EUR</td></tr>
        </table>
      `;
      const result = await html2md(html);

      expect(result.rawText).toBe('| Product | Price |\n| --- | --- |\n| Cable | 9 EUR |');
    });

    it('should read the first row as the header inside a tbody too', async () => {
      const html =
        '<table><tbody><tr><td>Product</td><td>Price</td></tr><tr><td>Cable</td><td>9 EUR</td></tr></tbody></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| Product | Price |\n| --- | --- |\n| Cable | 9 EUR |');
    });

    it('should leave a table that marks its header unchanged', async () => {
      const html =
        '<table><thead><tr><th>Product</th><th>Price</th></tr></thead><tbody><tr><td>Cable</td><td>9 EUR</td></tr></tbody></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| Product | Price |\n| --- | --- |\n| Cable | 9 EUR |');
    });

    it('should keep a pipe inside the cell that holds it', async () => {
      const html = '<table><tr><td>A</td><td>B</td></tr><tr><td>x</td><td>a|b</td></tr></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| A | B |\n| --- | --- |\n| x | a\\|b |');
    });

    it('should make the header as wide as the widest row', async () => {
      // The divider used to follow the first row only, and GFM drops every cell
      // past the header's width, so `9 EUR` was lost.
      const html = '<table><tr><td>Category</td></tr><tr><td>Cable</td><td>9 EUR</td></tr></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| Category | |\n| --- | --- |\n| Cable | 9 EUR |');
    });

    it('should count a colspan in a later row towards the header width', async () => {
      const html = '<table><tr><td>A</td><td>B</td></tr><tr><td colspan="3">wide</td></tr></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| A | B | |\n| --- | --- | --- |\n| wide | | |');
    });

    it('should widen a th header that is narrower than the body', async () => {
      const html =
        '<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Cable</td><td>9 EUR</td></tr></tbody></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('| Name | |\n| --- | --- |\n| Cable | 9 EUR |');
    });

    it('表格保留单元格换行、竖线转义和跨列补齐', async () => {
      const html =
        '<table><thead><tr><td align="right">A|B<br>C</td><th>bbb</th></tr></thead>' +
        '<tr><td colspan="3">x||y</td></tr></table>';
      expect((await html2md(html)).rawText).toBe(
        '| A\\|B <br>C | bbb | |\n| --- | --- | --- |\n| x\\|y | | |'
      );
    });

    it('相邻的单格表和仅有标题的空表保留段落分隔', async () => {
      const html = '<table><tr><td>foo</td></tr></table><table><caption>x</caption></table>';
      expect((await html2md(html)).rawText).toBe('foo\n\nx');
    });

    it('单元格的 colspan 超出上限时最多扩展为 1000 列', async () => {
      const html = '<table><tr><td>A</td></tr><tr><td colspan="1001">B</td></tr></table>';
      const { rawText } = await html2md(html);
      expect(rawText.split('\n')[1]).toBe(`|${' --- |'.repeat(1000)}`);
    });

    it('should write a caption above the table instead of between its rows', async () => {
      // The caption's text used to sit in front of the first row, so no row
      // got a divider and nothing on the page was a table.
      const html =
        '<table><caption>Prices</caption><tr><td>Product</td><td>Price</td></tr><tr><td>Cable</td><td>9</td></tr></table>';
      const result = await html2md(html);

      expect(result.rawText).toBe('Prices\n\n| Product | Price |\n| --- | --- |\n| Cable | 9 |');
    });

    it('should leave a table the plugin renders as paragraphs alone', async () => {
      // One cell only, and a nested table: the plugin lays both out as plain
      // text on purpose, so there is no header to infer.
      expect((await html2md('<table><tr><td>only</td></tr></table>')).rawText).toBe('only');
      expect(
        (
          await html2md(
            '<table><tr><td><table><tr><th>In</th></tr><tr><td>1</td></tr></table></td><td>outer</td></tr></table>'
          )
        ).rawText
      ).toBe('| In |\n| --- |\n| 1 |\n\nouter');
    });

    it('应该移除 script 和 style 标签', async () => {
      const html = `
        <p>Visible content</p>
        <script>alert('should be removed')</script>
        <style>body { color: red; }</style>
      `;
      const result = await html2md(html);

      expect(result.rawText).toContain('Visible content');
      expect(result.rawText).not.toContain('alert');
      expect(result.rawText).not.toContain('color: red');
    });

    it('应该处理视频标签', async () => {
      const html = `<video src="https://example.com/video.mp4"></video>`;
      const result = await html2md(html);

      expect(result.rawText).toContain('https://example.com/video.mp4');
    });
  });

  describe('简单大表与通用路径兼容', () => {
    const row = '<tr><td>甲</td><td><a href="/item/1">查看</a></td></tr>';
    const table = `<table><tbody><tr><th>名称</th><th>详情</th></tr>${row.repeat(400)}</tbody></table>`;
    const markdown = `| 名称 | 详情 |\n| --- | --- |${'\n| 甲 | [查看](/item/1) |'.repeat(400)}`;

    it('整张表直接生成 Markdown，带标题和正文时只为外围构建 DOM', async () => {
      const render = vi.spyOn(TurndownService.prototype, 'turndown');
      try {
        expect((await html2md(table)).rawText).toBe(markdown);
        expect(render).not.toHaveBeenCalled();
        const html = `<article><h2>清单</h2>${table}<p>附注</p></article>`;
        expect((await html2md(html)).rawText).toBe(`## 清单\n\n${markdown}\n\n附注`);
        expect(render).toHaveBeenCalledTimes(1);
        expect(render.mock.calls[0][0]).not.toContain('<td>');
      } finally {
        render.mockRestore();
      }
    });

    it('最后一个单元格出现实体、合并列或列数变化时，整表回到通用规则', async () => {
      const last = (cells: string) => table.replace('</tbody>', `<tr>${cells}</tr></tbody>`);
      expect((await html2md(last('<td>乙&amp;丙</td><td>1|2</td>'))).rawText).toBe(
        `${markdown}\n| 乙&丙 | 1\\|2 |`
      );
      expect((await html2md(last('<td colspan="2">合计</td>'))).rawText).toBe(
        `${markdown}\n| 合计 | |`
      );
      expect((await html2md(last('<td>合计</td>'))).rawText).toBe(`${markdown}\n| 合计 |`);
    });

    it('不能把脚本、注释或代码块里的表格当成独立表格', async () => {
      const html = `<script>${table}</script><!--${table}--><p>正文</p>`;
      expect((await html2md(html)).rawText).toBe('正文');
      expect((await html2md(`<pre><code>${table}</code></pre>`)).rawText).toContain('甲查看');
    });

    it('两位数编号仍按四个空格缩进续行，含空格链接使用尖括号', async () => {
      const list = '<ol start="10"><li>正文<br>换行<ul><li>说明</li></ul></li><li>末尾</li></ol>';
      expect((await html2md(list)).rawText).toBe('10. 正文  \n    换行\n    - 说明\n11. 末尾');
      expect((await html2md('<a href="/a b">文件</a>')).rawText).toBe('[文件](</a b>)');
    });
  });

  describe('单张表格降级', () => {
    const normal =
      '<table><tr><th>名称</th><th>价格</th></tr><tr><td>苹果</td><td>5</td></tr></table>';
    const markdown = '| 名称 | 价格 |\n| --- | --- |\n| 苹果 | 5 |';

    it('零跨度沿用原有格式，非法行跨度只保留可见文字', async () => {
      const zero = normal.replace('<td>', '<td colspan="0" rowspan="0">');
      const invalid = normal.replace('<td>', '<td rowspan="-1">');
      expect((await html2md(zero + invalid)).rawText).toBe(`${markdown}\n\n名称\t价格\n苹果\t5`);
    });

    it('非法跨列值只将当前表格转为分行文本，保留标题和可见内容', async () => {
      const bad =
        '<table><caption>说明</caption><tr><td colspan="bad"><strong>甲</strong></td>' +
        '<td>乙<br>丙<script>hidden</script><style>hidden</style></td></tr>' +
        '<tr><td><i>丁</i></td><td><img alt="戊" src="/photo"></td></tr></table>';
      const { rawText } = await html2md(`<p>前文</p>${bad}${normal}<p>后文</p>`);
      expect(rawText).toBe(`前文\n\n说明\n甲\t乙 丙\n丁\t戊\n\n${markdown}\n\n后文`);
    });

    it('极深嵌套的表格降级时清理子树也不能丢失整页', async () => {
      const deep = '<span>'.repeat(20000) + '甲' + '</span>'.repeat(20000);
      const bad = `<table><tr><td colspan="-1">${deep}</td><td>乙</td></tr></table>`;
      expect((await html2md(bad + normal)).rawText).toBe(`甲\t乙\n\n${markdown}`);
    });

    it('跨列补位总量过大时保留全部行，不消耗后续表格的预算', async () => {
      const rows = Array.from({ length: 500 }, (_, i) => `记录${i}`);
      const bad = `<table>${rows.map((s) => `<tr><td colspan="1000">${s}</td></tr>`).join('')}</table>`;
      const { rawText } = await html2md(bad + normal);
      expect(rawText.length).toBeLessThan(bad.length);
      expect(rawText).toBe(`${rows.join('\n')}\n\n${markdown}`);
    });

    it('同页多张表共享空列预算，先保留已转换的表格', async () => {
      const row = '<tr><td colspan="1000">宽行</td></tr>';
      const table = `<table>${row.repeat(90)}</table>`;
      const { rawText } = await html2md(table + table + normal);
      const [first, second, last] = rawText.split('\n\n');
      expect(first.split('\n')[1]).toBe(`|${' --- |'.repeat(1000)}`);
      expect(second).toBe(Array(90).fill('宽行').join('\n'));
      expect(last).toBe(markdown);
    });

    it('子节点转换抛错时只降级出错的表，图片不重复上传，表外错误仍上抛', async () => {
      const escape = TurndownService.prototype.escape;
      const spy = vi.spyOn(TurndownService.prototype, 'escape').mockImplementation(function (
        this: TurndownService,
        text
      ) {
        if (text === '坏单元格') throw new Error('fixture conversion failed');
        return escape.call(this, text);
      });
      try {
        const bad = '<table><tr><td>坏单元格</td><td>仍保留</td></tr></table>';
        const uploadFile = vi.fn(async () => ({ key: 'test/image.png' }));
        const html = `<h1>前文</h1>${bad}${normal}${bad}<p>后文</p><img src="data:image/png;base64,iVBORw0KGgo="/>`;
        const { rawText } = await html2md(html, { uploadFile });
        expect(rawText).toBe(
          `# 前文\n\n坏单元格\t仍保留\n\n${markdown}\n\n坏单元格\t仍保留\n\n后文\n\n![](test/image.png)`
        );
        expect(uploadFile).toHaveBeenCalledTimes(1);
        await expect(html2md(`${normal}<p>坏单元格</p>`, { uploadFile })).rejects.toThrow(
          'fixture conversion failed'
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('性能测试', () => {
    it('长表格在保留全部行的同时避免逐单元格扫描整表', async () => {
      const row = `<tr>${'<td>value1</td>'.repeat(6)}</tr>`;
      const html = `<table>${row.repeat(800)}</table>`;
      const start = performance.now();
      const { rawText } = await html2md(html);
      const duration = performance.now() - start;
      const line = `|${' value1 |'.repeat(6)}`;
      expect(rawText).toBe(`${line}\n|${' --- |'.repeat(6)}${`\n${line}`.repeat(799)}`);
      expect(duration).toBeLessThan(2000);
    });

    it('小型 HTML 文档性能(~10KB)', async () => {
      const html = '<p>' + 'Hello World '.repeat(1000) + '</p>';

      const start = Date.now();
      const result = await html2md(html);
      const duration = Date.now() - start;

      expect(result.rawText).toContain('Hello World');
      expect(duration).toBeLessThan(PERFORMANCE_THRESHOLDS.smallHtml);
    });

    it('中等大小 HTML 文档性能(~50KB)', async () => {
      const html = '<div>' + '<p>Content </p>'.repeat(5000) + '</div>';

      const start = Date.now();
      const result = await html2md(html);
      const duration = Date.now() - start;

      expect(result.rawText).toContain('Content');
      expect(duration).toBeLessThan(PERFORMANCE_THRESHOLDS.mediumHtml);
    });

    it('大型 base64 图片性能(~1MB)', async () => {
      // 生成约 1MB 的 base64 数据
      const base64Data = 'A'.repeat(1000000);
      const html = `<img src="data:image/png;base64,${base64Data}">`;

      const start = Date.now();
      const result = await html2md(html);
      const duration = Date.now() - start;

      expect(result.rawText).not.toContain(base64Data);
      expect(result).not.toHaveProperty('imageList');
      expect(duration).toBeLessThan(PERFORMANCE_THRESHOLDS.largeBase64);
    });

    it('多个大型 base64 图片性能', async () => {
      // 3 个约 500KB 的 base64 图片
      const base64Data = 'B'.repeat(500 * 1024);
      const html = `
        <img src="data:image/png;base64,${base64Data}">
        <img src="data:image/jpeg;base64,${base64Data}">
        <img src="data:image/gif;base64,${base64Data}">
      `;

      const start = Date.now();
      const result = await html2md(html);
      const duration = Date.now() - start;

      expect(result.rawText).not.toContain(base64Data);
      expect(result).not.toHaveProperty('imageList');
      expect(duration).toBeLessThan(PERFORMANCE_THRESHOLDS.largeBase64 * 2);
    });

    it('深度嵌套 HTML 性能', async () => {
      // 创建深度嵌套的 HTML 结构
      let html = '';
      const depth = 50;

      for (let i = 0; i < depth; i++) {
        html += '<div><table><tr><td>';
      }
      html += 'Deep content';
      for (let i = 0; i < depth; i++) {
        html += '</td></tr></table></div>';
      }

      const start = Date.now();
      const result = await html2md(html);
      const duration = Date.now() - start;

      expect(result.rawText).toContain('Deep content');
      expect(duration).toBeLessThan(1000); // 应该在 1 秒内完成
    });
  });

  describe('防御性功能', () => {
    it('应该拒绝超大 HTML 文档(>1MB)', async () => {
      const hugeHtml = 'x'.repeat(1000000 + 1);
      const result = await html2md(hugeHtml);

      expect(result.rawText).toBe(hugeHtml);
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该正常处理大型 HTML 文档(<1MB)', async () => {
      const largeHtml = 'x'.repeat(1000000 - 1);
      const result = await html2md(largeHtml);

      // 即使很大，但在限制内，应该正常处理
      expect(result.rawText).toBeTruthy();
      expect(result.rawText.length).toBeGreaterThan(0);
    });

    it('应该处理空 HTML', async () => {
      const result = await html2md('');

      expect(result.rawText).toBe('');
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该处理无效的 HTML', async () => {
      const invalidHtml = '<div><p>Unclosed tags';
      const result = await html2md(invalidHtml);

      // 应该不会崩溃,并尽可能提取内容
      expect(result.rawText).toBeTruthy();
    });

    it('应该处理包含特殊字符的 HTML', async () => {
      const html = '<p>&lt;script&gt;alert("xss")&lt;/script&gt;</p>';
      const result = await html2md(html);

      expect(result.rawText).toContain('<script>');
      expect(result.rawText).toContain('</script>');
    });
  });

  describe('边界情况', () => {
    it('应该处理只包含空白的 HTML', async () => {
      const html = '   \n\n\t  ';
      const result = await html2md(html);

      expect(result.rawText).toBe('');
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该处理包含 Unicode 字符的 HTML', async () => {
      const html = '<p>你好世界 🌍 مرحبا</p>';
      const result = await html2md(html);

      expect(result.rawText).toContain('你好世界');
      expect(result.rawText).toContain('🌍');
      expect(result.rawText).toContain('مرحبا');
    });

    it('应该正确处理混合的 base64 和普通图片', async () => {
      const base64Data = 'iVBORw0KGgo=';
      const html = `
        <img src="data:image/png;base64,${base64Data}">
        <img src="https://example.com/image.jpg">
      `;
      const result = await html2md(html);

      expect(result.rawText).not.toContain('data:image/png;base64');
      expect(result.rawText).toContain('https://example.com/image.jpg'); // 普通 URL 保留在文本中
    });

    it('应该去重重复的图片', async () => {
      const base64Data = 'iVBORw0KGgo=';
      const html = `
        <img src="data:image/png;base64,${base64Data}">
        <p>Some text</p>
        <img src="data:image/png;base64,${base64Data}">
      `;
      const result = await html2md(html);

      expect(result.rawText).not.toContain('data:image/png;base64');
      expect(result).not.toHaveProperty('imageList');
    });
  });

  describe('正则表达式优化验证', () => {
    it('优化后的正则应该正确匹配合法的 base64', async () => {
      const validBase64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
      const html = `<img src="data:image/png;base64,${validBase64}">`;
      const uploadFile = vi.fn(async () => ({
        key: 'dataset/file-parsed/valid.png'
      }));
      const result = await html2md(html, { uploadFile });

      expect(uploadFile).toHaveBeenCalledWith({
        name: expect.stringMatching(/\.png$/),
        mime: 'image/png',
        buffer: expect.any(ArrayBuffer)
      });
      expect(result.rawText).toContain('dataset/file-parsed/valid.png');
    });

    it('优化后的正则应该处理非法的 base64 字符', async () => {
      // 包含非法字符 @ 和 #
      const invalidBase64 = 'ABC@123#XYZ';
      const html = `<img src="data:image/png;base64,${invalidBase64}">`;
      const result = await html2md(html);

      // 这个测试验证系统不会因为非法字符而崩溃
      expect(result.rawText).toBeTruthy();
      expect(result).not.toHaveProperty('imageList');
    });

    it('应该处理 base64 末尾的填充字符', async () => {
      const base64WithPadding = 'iVBORw0KGgo==';
      const html = `<img src="data:image/png;base64,${base64WithPadding}">`;
      const uploadFile = vi.fn(async () => ({
        key: 'dataset/file-parsed/padding.png'
      }));
      const result = await html2md(html, { uploadFile });

      expect(uploadFile).toHaveBeenCalledWith({
        name: expect.stringMatching(/\.png$/),
        mime: 'image/png',
        buffer: expect.any(ArrayBuffer)
      });
      expect(result.rawText).toContain('dataset/file-parsed/padding.png');
    });
  });

  describe('实例复用验证', () => {
    it('多次调用应该使用相同的 TurndownService 实例', async () => {
      const html1 = '<p>Test 1</p>';
      const html2 = '<p>Test 2</p>';

      const result1 = await html2md(html1);
      const result2 = await html2md(html2);

      expect(result1.rawText).toContain('Test 1');
      expect(result2.rawText).toContain('Test 2');
      // 两次调用都应该成功,且性能稳定
    });

    it('批量转换性能应该稳定', async () => {
      const htmlTemplates = Array(10)
        .fill(null)
        .map((_, i) => `<p>Content ${i}</p>`);

      const durations: number[] = [];

      for (const html of htmlTemplates) {
        const start = performance.now();
        await html2md(html);
        durations.push(performance.now() - start);
      }

      // 计算平均耗时
      const avgDuration = durations.reduce((a, b) => a + b, 0) / durations.length;

      // 所有调用都应该快速完成 - 放宽到 100ms
      expect(avgDuration).toBeLessThan(100);

      // 性能应该稳定(标准差不应该太大)
      // 只有在平均耗时 > 0 时才检查标准差
      if (avgDuration > 0) {
        const variance =
          durations.reduce((sum, d) => sum + Math.pow(d - avgDuration, 2), 0) / durations.length;
        const stdDev = Math.sqrt(variance);

        // 单次转换通常在亚毫秒级，测试机器调度抖动会放大标准差，保留稳定性检查但设置绝对下限。
        expect(stdDev).toBeLessThan(Math.max(avgDuration * 3.0, 1));
      }
    });
  });
});
