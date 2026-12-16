import { describe, expect, it } from 'vitest';
import { simpleText } from '@fastgpt/global/common/string/tools';
import {
  buildPageMetadataFromCharSpan,
  getCollectionPageBoundaries,
  getDataPageLines,
  getDataPageRange,
  getLineStartOffsets,
  lineOfOffset,
  locateChunksInText,
  mapPageBoundariesAfterTransform,
  normalizePageBoundaries,
  normalizeWithOffsets,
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
  it('从 metadata.pageRange 命名空间读取字符偏移与行号，非法值忽略', () => {
    expect(
      getDataPageLines({
        pageRange: { startLine: 1, endLine: 5, startChar: 0, endChar: 20 }
      })
    ).toEqual({
      startLine: 1,
      endLine: 5,
      startChar: 0,
      endChar: 20
    });
    expect(
      getDataPageLines({
        pageRange: { startLine: 0, endLine: -1, startChar: 1.5, endChar: 'x' }
      })
    ).toEqual({
      startLine: undefined,
      endLine: undefined,
      startChar: undefined,
      endChar: undefined
    });
  });

  it('不读顶层同名键（用户自定义 metadata 的 startLine 等不被当成系统定位信息）', () => {
    expect(getDataPageLines({ startLine: 1, endLine: 5, startChar: 0, endChar: 20 })).toEqual({});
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

describe('getDataPageRange（写入时定稿的页码直读）', () => {
  it('pageRange.pageStart/pageEnd 有效时直出', () => {
    expect(getDataPageRange({ pageRange: { pageStart: 2, pageEnd: 5 } })).toEqual({
      pageStart: 2,
      pageEnd: 5
    });
  });

  it('缺失/非法返回 null', () => {
    expect(getDataPageRange({})).toBeNull();
    expect(getDataPageRange({ pageRange: { pageStart: 0, pageEnd: 2 } })).toBeNull();
    expect(getDataPageRange({ pageRange: { pageStart: 3, pageEnd: 2 } })).toBeNull();
    expect(getDataPageRange(null)).toBeNull();
  });

  it('不读顶层同名键（用户自定义 metadata 的 pageStart 不被当成页码）', () => {
    expect(getDataPageRange({ pageStart: 42, pageEnd: 43 })).toBeNull();
  });
});

describe('normalizeWithOffsets', () => {
  it('与 simpleText 结果一致，并给出等长的原文索引', () => {
    const samples = [
      'abc',
      '  a\r\nb\r\n\r\n\r\nc  d\n\n\n\n',
      'x   y\n\n\n\nz',
      '\u0000a\u0008b'
    ];
    for (const raw of samples) {
      const { text, offsets } = normalizeWithOffsets(raw);
      expect(text).toBe(simpleText(raw));
      expect(offsets.length).toBe(text.length);
    }
  });
});

describe('locateChunksInText', () => {
  it('顺序定位 chunk 字符区间（含空白归一化）', () => {
    const raw = 'aaaa  bbbb\n\n\n\ncccc';
    const { text } = normalizeWithOffsets(raw);
    expect(text).toBe(simpleText(raw));
    const chunks = text.split('\n\n');
    const spans = locateChunksInText(raw, chunks);
    expect(spans.every(Boolean)).toBe(true);
    expect(spans.map((s) => simpleText(raw.slice(s!.startChar, s!.endChar)))).toEqual(chunks);
  });

  it('支持重叠分块（overlap）', () => {
    const spans = locateChunksInText('abcdefghij', ['abcde', 'defgh', 'ghij']);
    expect(spans).toEqual([
      { startChar: 0, endChar: 5 },
      { startChar: 3, endChar: 8 },
      { startChar: 6, endChar: 10 }
    ]);
  });

  it('块首带标题链前缀（与原文不相邻）时按剩余正文定位', () => {
    const raw = '# 章节一\n\n正文甲\n\n正文乙\n\n正文丙';
    const chunk = '# 章节一\n正文甲\n\n正文乙';
    const spans = locateChunksInText(raw, [chunk]);
    expect(spans[0]).toEqual({
      startChar: raw.indexOf('正文甲'),
      endChar: raw.indexOf('正文乙') + '正文乙'.length
    });
  });

  it('找不到的块返回 undefined（fail-closed）', () => {
    const spans = locateChunksInText('hello world', ['hello', 'not-exist']);
    expect(spans[0]).toEqual({ startChar: 0, endChar: 5 });
    expect(spans[1]).toBeUndefined();
  });
});

describe('buildPageMetadataFromCharSpan', () => {
  const raw = 'line1\nline2\nline3\nline4\nline5';
  const lineStarts = getLineStartOffsets(raw);

  it('行号边界：字符区间算 startLine/endLine 与页码', () => {
    expect(lineOfOffset(lineStarts, 0)).toBe(1);
    expect(lineOfOffset(lineStarts, 17)).toBe(3);
    const meta = buildPageMetadataFromCharSpan({
      pageBoundaries: [1, 3],
      startChar: 0,
      endChar: 18,
      lineStarts
    });
    expect(meta).toEqual({
      pageRange: {
        startChar: 0,
        endChar: 18,
        startLine: 1,
        endLine: 3,
        pageStart: 1,
        pageEnd: 2
      }
    });
  });

  it('字符边界：直接按字符区间算', () => {
    const meta = buildPageMetadataFromCharSpan({
      pageBoundaries: [0, 18],
      startChar: 0,
      endChar: 18,
      lineStarts
    });
    expect(meta).toMatchObject({ pageRange: { pageStart: 1, pageEnd: 1 } });
  });

  it('空区间返回 undefined', () => {
    expect(
      buildPageMetadataFromCharSpan({ pageBoundaries: [0, 10], startChar: 5, endChar: 5, lineStarts })
    ).toBeUndefined();
  });
});

describe('mapPageBoundariesAfterTransform（清洗/图片转存后坐标映射）', () => {
  it('文本未变时原样返回', () => {
    expect(mapPageBoundariesAfterTransform({ before: 'a\nb\nc', after: 'a\nb\nc', boundaries: [1, 2] })).toEqual([1, 2]);
  });

  it('结尾改写（公共前后缀）里未受影响的边界成功映射', () => {
    const before = 'p1\np2\np3\nIMAGE_BASE64_LONG';
    const after = 'p1\np2\np3\nIMG_KEY';
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 2, 3] })).toEqual([1, 2, 3]);
  });

  it('边界落在被改写区间内 → 返回 undefined（fail-closed）', () => {
    const before = 'p1\n\n\n\np2';
    const after = 'p1\n\np2';
    // 行号边界 4 在原文里，但清洗后文本被压缩，无法保证对应 → 丢弃
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 4] })).toBeUndefined();
  });

  it('仅 trim 两端空白时整体左移映射', () => {
    const before = '  p1\np2\n';
    const after = 'p1\np2';
    const mapped = mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 2] });
    expect(mapped).toEqual([1, 2]);
  });
});
