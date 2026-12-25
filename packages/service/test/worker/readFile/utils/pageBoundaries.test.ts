import { describe, expect, it } from 'vitest';
import {
  boundariesFromJoinedPages,
  buildPageBoundariesFromPageStarts
} from '../../../../worker/readFile/utils/pageBoundaries';

describe('boundariesFromJoinedPages', () => {
  it('按 \\n\\n 拼接的页文本累加字符偏移', () => {
    expect(boundariesFromJoinedPages(['aa', 'bbb', 'c'])).toEqual([0, 4, 9]);
  });

  it('空列表返回 undefined', () => {
    expect(boundariesFromJoinedPages([])).toBeUndefined();
  });
});

describe('buildPageBoundariesFromPageStarts', () => {
  it('逐页起点完整时直接作为边界返回（精确，无字符偏差）', () => {
    expect(buildPageBoundariesFromPageStarts([0, 25, 61])).toEqual([0, 25, 61]);
  });

  it('任一页缺失（空页）就整体放弃：不插值、不猜', () => {
    expect(buildPageBoundariesFromPageStarts([0, undefined, 61])).toBeUndefined();
    expect(buildPageBoundariesFromPageStarts([0, undefined])).toBeUndefined();
  });

  it('首元素不是 0 或非严格递增时放弃', () => {
    expect(buildPageBoundariesFromPageStarts([3, 25])).toBeUndefined();
    expect(buildPageBoundariesFromPageStarts([0, 25, 25])).toBeUndefined();
    expect(buildPageBoundariesFromPageStarts([0, 30, 25])).toBeUndefined();
  });

  it('空数组返回 undefined', () => {
    expect(buildPageBoundariesFromPageStarts([])).toBeUndefined();
  });
});
