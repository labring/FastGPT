import { describe, expect, it } from 'vitest';
import {
  getCollectionPageBoundaries,
  getDataPageLines,
  normalizePageBoundaries,
  resolvePageRange
} from '@fastgpt/service/core/dataset/pageRange';

describe('normalizePageBoundaries', () => {
  it('接受 1 起始的行号边界与 0 起始的字符偏移边界', () => {
    expect(normalizePageBoundaries([1, 11, 26])).toEqual([1, 11, 26]);
    expect(normalizePageBoundaries([0, 100, 250])).toEqual([0, 100, 250]);
  });

  it('任一元素非法（重复/非整数/非数字/乱序/首元素非 0|1）则整体放弃', () => {
    expect(normalizePageBoundaries([1, 11, 11, 26])).toBeUndefined();
    expect(normalizePageBoundaries([1, 11, 0, 26])).toBeUndefined();
    expect(normalizePageBoundaries([1, 11.5, 26])).toBeUndefined();
    expect(normalizePageBoundaries([1, '3', 26])).toBeUndefined();
    expect(normalizePageBoundaries([2, 3])).toBeUndefined();
    expect(normalizePageBoundaries([])).toBeUndefined();
    expect(normalizePageBoundaries(null)).toBeUndefined();
  });
});

describe('getCollectionPageBoundaries', () => {
  it('仅 pagingStatus=done 且边界合法时返回', () => {
    expect(getCollectionPageBoundaries({ pagingStatus: 'done', pageBoundaries: [1, 11] })).toEqual([1, 11]);
    expect(
      getCollectionPageBoundaries({ pagingStatus: 'stale', pageBoundaries: [1, 11] })
    ).toBeUndefined();
    expect(getCollectionPageBoundaries({ pageBoundaries: [1, 11] })).toBeUndefined();
    expect(getCollectionPageBoundaries(null)).toBeUndefined();
  });
});

describe('getDataPageLines', () => {
  it('读取字符偏移与行号，非法值忽略', () => {
    expect(getDataPageLines({ startLine: 1, endLine: 5, startChar: 0, endChar: 20 })).toEqual({
      startLine: 1,
      endLine: 5,
      startChar: 0,
      endChar: 20
    });
    expect(
      getDataPageLines({ startLine: 0, endLine: -1, startChar: 1.5, endChar: 'x' })
    ).toEqual({
      startLine: undefined,
      endLine: undefined,
      startChar: undefined,
      endChar: undefined
    });
  });
});

describe('resolvePageRange（行号边界）', () => {
  const boundaries = [1, 11, 26];

  it('单页', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 3, endLine: 8 })).toEqual({
      pageStart: 1,
      pageEnd: 1
    });
  });

  it('跨页返回闭区间', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 8, endLine: 15 })).toEqual({
      pageStart: 1,
      pageEnd: 2
    });
  });

  it('末页无右边界', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 30, endLine: 99 })).toEqual({
      pageStart: 3,
      pageEnd: 3
    });
  });

  it('单位不匹配 / 非法输入返回 null', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startChar: 0, endChar: 99 })).toBeNull();
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 10, endLine: 2 })).toBeNull();
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 1 })).toBeNull();
    expect(resolvePageRange({ pageBoundaries: [2, 3], startLine: 1, endLine: 2 })).toBeNull();
  });
});

describe('resolvePageRange（字符偏移边界，endChar 排他）', () => {
  // 3 页：第 1 页 [0,100)，第 2 页 [100,250)，第 3 页 [250, …)
  const boundaries = [0, 100, 250];

  it('块恰好结束于页尾（endChar == 下一页起点）不误判跨页', () => {
    expect(
      resolvePageRange({ pageBoundaries: boundaries, startChar: 10, endChar: 100 })
    ).toEqual({ pageStart: 1, pageEnd: 1 });
  });

  it('块跨页返回区间', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startChar: 90, endChar: 120 })).toEqual({
      pageStart: 1,
      pageEnd: 2
    });
  });

  it('字符边界配行号字段（单位不匹配）返回 null', () => {
    expect(resolvePageRange({ pageBoundaries: boundaries, startLine: 1, endLine: 2 })).toBeNull();
  });
});
