import { describe, expect, it } from 'vitest';
import {
  boundariesFromJoinedPages,
  buildPageBoundaries
} from '../../../../worker/readFile/utils/pageBoundaries';

describe('boundariesFromJoinedPages', () => {
  it('按 \\n\\n 拼接的页文本累加字符偏移', () => {
    expect(boundariesFromJoinedPages(['aa', 'bbb', 'c'])).toEqual([0, 4, 9]);
  });

  it('空列表返回 undefined', () => {
    expect(boundariesFromJoinedPages([])).toBeUndefined();
  });
});

describe('buildPageBoundaries', () => {
  const p1 = '第一页的内容在这里写一些字';
  const p2 = '第二页的内容也在这里写一些字';
  const p3 = '第三页的内容继续写一些字';

  it('每页锚点都能命中时返回字符偏移', () => {
    const rawText = `${p1}\n\n${p2}\n\n${p3}`;
    expect(buildPageBoundaries(rawText, [p1, p2, p3])).toEqual([
      0,
      p1.length + 2,
      p1.length + 2 + p2.length + 2
    ]);
  });

  it('任一页找不到锚点就返回 undefined（不插值、不猜页码）', () => {
    const rawText = `${p1}\n\n${p3}`;
    expect(buildPageBoundaries(rawText, [p1, p2, p3])).toBeUndefined();
  });

  it('空白页（无文本页）不会把正文归到空白页：返回 undefined', () => {
    // 第 1 页有正文、第 2 页空白
    const rawText = `${p1}`;
    expect(buildPageBoundaries(rawText, [p1, ''])).toBeUndefined();
  });

  it('全部页面都找不到锚点时返回 undefined', () => {
    expect(buildPageBoundaries('完全无关的一段文本内容', [p1, p2])).toBeUndefined();
  });

  it('页文本过短（归一化后 < 8 字）时跳过锚点', () => {
    expect(buildPageBoundaries('一些文本', ['短', '也短'])).toBeUndefined();
  });

  it('页首是页眉时跳过前缀重试仍能锚定（页码级正确）', () => {
    const body = (n: string) => `第${n}页的正文内容从这里开始写一些足够长的文字内容`;
    const rawText = `${body('一')}\n\n${body('二')}\n\n${body('三')}`;
    // page.text 带页眉（后处理前的原始页文本），页眉 '机密 Page N' 归一化后占 7 字
    const pageTexts = [
      `机密 Page 1\n${body('一')}`,
      `机密 Page 2\n${body('二')}`,
      `机密 Page 3\n${body('三')}`
    ];
    const b = buildPageBoundaries(rawText, pageTexts)!;
    expect(b).toHaveLength(3);
    expect(b[0]).toBe(0);
    // 锚点允许 PROBE_SKIP_PREFIX 步长内的字符级偏差（探针无法得知页眉精确长度），
    // 但页码归属必须正确：这里验证各页首/尾字符的归属页
    const pageOf = (boundaries: number[], offset: number) => {
      let page = 1;
      boundaries.forEach((start, i) => {
        if (start <= offset) page = i + 1;
      });
      return page;
    };
    expect(pageOf(b, body('一').length - 1)).toBe(1);
    expect(pageOf(b, body('一').length)).toBe(1);
    expect(pageOf(b, body('一').length + 2 + 1)).toBe(2);
    expect(pageOf(b, body('一').length + 2 + body('二').length)).toBe(2);
    expect(pageOf(b, body('一').length + 2 + body('二').length + 2 + 1)).toBe(3);
    // 锚点不早于真实页起点，且偏差在首个命中步长内（页眉 7 字 → skip=8 → 偏 1）
    expect(b[1]).toBeGreaterThanOrEqual(body('一').length + 2);
    expect(b[1]).toBeLessThanOrEqual(body('一').length + 2 + 4);
    expect(b[2]).toBeGreaterThanOrEqual(body('一').length + 2 + body('二').length + 2);
  });
});
