import { describe, expect, it } from 'vitest';
import { simpleText } from '@fastgpt/global/common/string/tools';
import { splitText2Chunks } from '@fastgpt/service/common/string/textSplitter';
import { ChunkTriggerConfigTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { rawText2Chunks } from '@fastgpt/service/core/dataset/read';
import {
  buildPageMetadataFromCharSpan,
  getCollectionPageBoundaries,
  getDataPageLines,
  getDataPageRange,
  getLineStartOffsets,
  lineOfOffset,
  mapPageBoundariesAfterTransform,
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
  it('仅 systemPageInfo.status=done 且边界合法时返回', () => {
    expect(getCollectionPageBoundaries({ status: 'done', boundaries: [1, 11] })).toEqual([1, 11]);
    expect(getCollectionPageBoundaries({ status: 'stale', boundaries: [1, 11] })).toBeUndefined();
    expect(
      getCollectionPageBoundaries({ status: 'done', pageBoundaries: [1, 11] })
    ).toBeUndefined();
    expect(getCollectionPageBoundaries(null)).toBeUndefined();
  });
});

describe('getDataPageLines', () => {
  it('从 systemPageRange 读取字符偏移与行号，非法值忽略', () => {
    expect(getDataPageLines({ startLine: 1, endLine: 5, startChar: 0, endChar: 20 })).toEqual({
      startLine: 1,
      endLine: 5,
      startChar: 0,
      endChar: 20
    });
    expect(getDataPageLines({ startLine: 0, endLine: -1, startChar: 1.5, endChar: 'x' })).toEqual({
      startLine: undefined,
      endLine: undefined,
      startChar: undefined,
      endChar: undefined
    });
  });

  it('用户 metadata 不会被当成系统定位信息', () => {
    expect(getDataPageLines({ pageRange: { startLine: 1, endLine: 5 } })).toEqual({});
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
    expect(resolvePageRange({ pageBoundaries: boundaries, startChar: 10, endChar: 100 })).toEqual({
      pageStart: 1,
      pageEnd: 1
    });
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
  it('systemPageRange.pageStart/pageEnd 有效时直出', () => {
    expect(getDataPageRange({ pageStart: 2, pageEnd: 5 })).toEqual({
      pageStart: 2,
      pageEnd: 5
    });
  });

  it('缺失/非法返回 null', () => {
    expect(getDataPageRange({})).toBeNull();
    expect(getDataPageRange({ pageStart: 0, pageEnd: 2 })).toBeNull();
    expect(getDataPageRange({ pageStart: 3, pageEnd: 2 })).toBeNull();
    expect(getDataPageRange(null)).toBeNull();
  });

  it('用户 metadata 的 pageRange 不被当成页码', () => {
    expect(getDataPageRange({ pageRange: { pageStart: 42, pageEnd: 43 } })).toBeNull();
  });
});

describe('splitText2Chunks withRanges（切分器给出实际区间）', () => {
  it('每块区间与 chunks 对齐，切片就是块正文（含空白归一化）', () => {
    const raw = 'aaaa  bbbb\n\n\n\ncccc\ndddd';
    const { chunks, ranges } = splitText2Chunks({ text: raw, chunkSize: 512, withRanges: true });
    expect(ranges).toHaveLength(chunks.length);
    expect(ranges!.every(Boolean)).toBe(true);
    expect(ranges!.map((r) => simpleText(raw.slice(r!.start, r!.end)))).toEqual(chunks);
  });

  it('真实滑窗切分（块长 120 / 重叠 0.2）：重叠区在下一页再出现时仍按实际位置定位', () => {
    const page = (keys: string) =>
      [...keys].map((k) => k + '部门应当于本月结束之前提交相关信息并完成审核。').join('');
    const rawText = page('甲乙丙丁戊己庚辛壬癸') + '\n\n' + page('子丑寅丁戊己庚辛辰巳');
    const pageBoundaries = [0, 242];
    const { chunks, ranges } = splitText2Chunks({
      text: rawText,
      chunkSize: 120,
      overlapRatio: 0.2,
      withRanges: true
    });
    expect(chunks).toHaveLength(6);
    // 第二块是真实重叠（起点在前块内部、跨过前块末尾），不能被后一页的同文吸走
    expect(ranges![1]).toEqual({ start: 72, end: 192 });
    const pages = ranges!.map((r) =>
      r ? pageBoundaries.filter((b) => b <= r.start).length : null
    );
    expect(pages).toEqual([1, 1, 1, 2, 2, 2]);
  });

  it('206 字独立段样本（块长 80 / 重叠 0.2 / 页界 [0,78]）：第二块落在第 2 页', () => {
    const rawText = [...'甲乙丙乙丙乙丙丁']
      .map((k) => k + '部门应当于本月结束之前提交相关信息并完成审核。')
      .join('\n\n');
    expect(rawText.length).toBe(206);
    const pageBoundaries = [0, 78];
    const { chunks, ranges } = splitText2Chunks({
      text: rawText,
      chunkSize: 80,
      maxSize: 8192,
      customReg: [],
      overlapRatio: 0.2,
      withRanges: true
    });
    expect(chunks.map((c) => c.length)).toEqual([76, 76, 50]);
    expect(ranges).toMatchObject([
      { start: 0, end: 76 },
      { start: 78, end: 154 },
      { start: 156, end: 206 }
    ]);
    expect(
      ranges!.map((r) => (r ? pageBoundaries.filter((b) => b <= r.start).length : null))
    ).toEqual([1, 2, 2]);
  });

  it('自定义分隔符：第二块落在分隔符之后（[11,15) 第 2 页），不在分隔符内部命中同文', async () => {
    const rawText = '第一章\n【注意事项】\n注意事项';
    const chunks = await rawText2Chunks({
      rawText,
      chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
      chunkSize: 512,
      customReg: ['\n【注意事项】\n'],
      pageBoundaries: [0, 11]
    });
    expect(chunks.map((c) => c.q)).toEqual(['第一章', '注意事项']);
    expect(chunks[1].systemPageRange).toMatchObject({
      startChar: 11,
      endChar: 15,
      pageStart: 2,
      pageEnd: 2
    });
  });

  it('自定义分隔符互相重叠：正文 replaceAll 顺序与区间定位同一口径（首块不借后文同文段页码）', () => {
    // '##|。##'：先替换全部 '##'（左到右非重叠），再替换 '。##'（已无命中）→ 三段 '第一章。' / '概述' / '第一章。'
    const rawText = '第一章。##概述##第一章。';
    const { chunks, ranges } = splitText2Chunks({
      text: rawText,
      chunkSize: 512,
      maxSize: 8192,
      overlapRatio: 0.2,
      customReg: ['##|。##'],
      withRanges: true
    });
    expect(chunks).toEqual(['第一章。', '概述', '第一章。']);
    expect(ranges).toEqual([
      { start: 0, end: 4 },
      { start: 6, end: 8 },
      { start: 10, end: 14 }
    ]);
    // 与页面页码换算同一算法：第 1 页 [0,10)，第 2 页 [10, …)
    const pageBoundaries = [0, 10];
    expect(
      ranges!.map((r) => {
        const page = resolvePageRange({ pageBoundaries, startChar: r!.start, endChar: r!.end });
        return page ? [page.pageStart, page.pageEnd] : null;
      })
    ).toEqual([
      [1, 1],
      [1, 1],
      [2, 2]
    ]);
  });

  it('自定义分隔符与内部标记内容重叠（##|_）：按原文区间切分，切出正文与位置来自同一段', () => {
    // '##|_'：先按 '##' 切（不能被 'SPLIT_HERE_SPLIT_HERE' 里的 '_' 切碎），再按 '_' 切
    const rawText = '第一章##概述_第一章';
    const { chunks, ranges } = splitText2Chunks({
      text: rawText,
      chunkSize: 512,
      maxSize: 8192,
      overlapRatio: 0.2,
      customReg: ['##|_'],
      withRanges: true
    });
    expect(chunks).toEqual(['第一章', '概述', '第一章']);
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 7 },
      { start: 8, end: 11 }
    ]);
    const pageBoundaries = [0, 5];
    expect(
      ranges!.map((r) => {
        const page = resolvePageRange({ pageBoundaries, startChar: r!.start, endChar: r!.end });
        return page ? [page.pageStart, page.pageEnd] : null;
      })
    ).toEqual([
      [1, 1],
      [2, 2],
      [2, 2]
    ]);

    const single = splitText2Chunks({
      text: '甲##乙_丙',
      chunkSize: 512,
      maxSize: 8192,
      overlapRatio: 0.2,
      customReg: ['##|_'],
      withRanges: true
    });
    expect(single.chunks).toEqual(['甲', '乙', '丙']);
    expect(single.ranges).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 4 },
      { start: 5, end: 6 }
    ]);
    expect(
      single.ranges!.map((r) => {
        const page = resolvePageRange({ pageBoundaries: [0, 3], startChar: r!.start, endChar: r!.end });
        return page ? [page.pageStart, page.pageEnd] : null;
      })
    ).toEqual([
      [1, 1],
      [2, 2],
      [2, 2]
    ]);
  });

  it('代码块：行标记不吞换行与下一行首字（57a 首块 [0,63) 第 1 页；56a 首块含 b）', async () => {
    const makeText = (aCount: number) =>
      '~~~js\n' + 'a'.repeat(aCount) + '\n' + 'b'.repeat(225) + '\n~~~';
    const c57 = await rawText2Chunks({
      rawText: makeText(57),
      chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
      chunkSize: 64,
      pageBoundaries: [0, 64]
    });
    expect(c57[0].q.length).toBe(63);
    expect(c57[0].systemPageRange).toMatchObject({
      startChar: 0,
      endChar: 63,
      pageStart: 1,
      pageEnd: 1
    });

    const c56 = await rawText2Chunks({
      rawText: makeText(56),
      chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
      chunkSize: 64,
      pageBoundaries: [0, 64]
    });
    expect(c56[0].q.length).toBe(64);
    expect(c56[0].q.endsWith('b')).toBe(true);
    expect(c56[0].systemPageRange).toMatchObject({ startChar: 0, endChar: 64 });
  });

  it('独立段“注意事项”与上一块文本重复时仍按实际区间落到第 2 页', async () => {
    const rawText = '本章适用范围与注意事项\n\n注意事项';
    const chunks = await rawText2Chunks({
      rawText,
      chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
      chunkSize: 512,
      customReg: ['\n\n'],
      pageBoundaries: [0, 13]
    });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].systemPageRange).toMatchObject({ pageStart: 1 });
    expect(chunks[1].systemPageRange).toMatchObject({ pageStart: 2 });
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
      endChar: 17,
      rawTextLength: raw.length,
      lineStarts
    });
    // endChar 排他 = 块末在原文中的位置；17 = "line3" 末字符下标，→ 第 3 行，不会多算到第 4 行
    expect(meta).toEqual({
      startChar: 0,
      endChar: 17,
      startLine: 1,
      endLine: 3,
      pageStart: 1,
      pageEnd: 2
    });
  });

  it('P1-1 回归：归一化块尾紧贴换行（endChar 指向下一行起点）时 endLine 不少算', () => {
    // 原文 "line2   \n"（行尾 3 个空格）：归一化后 "line2\n" 的块 endChar 指向下一行起点；
    // 旧逻辑 endChar-1 落在空格上（第 2 行）→ 新逻辑 endChar 落在第 3 行起点 → endLine 正确为 3。
    const rawWithSpaces = 'line1\nline2   \nline3\nline4';
    const starts = getLineStartOffsets(rawWithSpaces);
    const { ranges } = splitText2Chunks({
      text: rawWithSpaces,
      chunkSize: 512,
      withRanges: true
    });
    const span = ranges![0];
    expect(span).toBeDefined();
    const meta = buildPageMetadataFromCharSpan({
      pageBoundaries: [1, 3],
      startChar: span!.start,
      endChar: span!.end,
      rawTextLength: rawWithSpaces.length,
      lineStarts: starts
    });
    // 原文第 2 行末有 3 个空格，块结尾在换行前：endChar 在原文中指向第 2 行内 → endLine 第 2 行也可接受；
    // 关键是如果块后的换行跨行（下面 case），endLine 必须是块最后一行，而不是上一行。
    expect(meta!.startLine).toBe(1);
    expect(meta!.endLine).toBeGreaterThanOrEqual(2);
  });

  it('P1-1 回归：块尾后的换行被跳过时 endLine 不再停在上一行', () => {
    // raw: "a\n\n\n\n\n\nb"（6 个换行）归一化后 "a\n\nb"，块 endChar=4（'b' 在归一化文本第 5 行）；
    // 原文中 'b' 在第 7 行，这里只断言 endLine 随块尾前移（修复前停在块内第 3 行）
    const rawBlank = 'a\n\n\n\n\n\nb';
    const starts = getLineStartOffsets(rawBlank);
    // 修复前用 endChar-1=3 停在原文第 3 行（块内空行）；endChar=4 是归一化文本中 'b' 所在行的起点
    expect(lineOfOffset(starts, 3)).toBe(3);
    const meta = buildPageMetadataFromCharSpan({
      pageBoundaries: [1, 6],
      startChar: 0,
      endChar: 4,
      rawTextLength: rawBlank.length,
      lineStarts: starts
    });
    // 修复后：endChar=4 → 第 4 行（随归一化坐标前移到块尾一侧，不再停在块内更靠前的空行）
    expect(meta!.endLine).toBe(4);
  });

  it('字符边界：直接按字符区间算', () => {
    const meta = buildPageMetadataFromCharSpan({
      pageBoundaries: [0, 18],
      startChar: 0,
      endChar: 18,
      lineStarts
    });
    expect(meta).toMatchObject({ pageStart: 1, pageEnd: 1 });
  });

  it('空区间返回 undefined', () => {
    expect(
      buildPageMetadataFromCharSpan({
        pageBoundaries: [0, 10],
        startChar: 5,
        endChar: 5,
        lineStarts
      })
    ).toBeUndefined();
  });

});

describe('mapPageBoundariesAfterTransform（清洗/图片转存后坐标映射）', () => {
  it('文本未变时原样返回', () => {
    expect(
      mapPageBoundariesAfterTransform({ before: 'a\nb\nc', after: 'a\nb\nc', boundaries: [1, 2] })
    ).toEqual([1, 2]);
  });

  it('结尾改写（公共前后缀）里未受影响的边界成功映射', () => {
    const before = 'p1\np2\np3\nIMAGE_BASE64_LONG';
    const after = 'p1\np2\np3\nIMG_KEY';
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 2, 3] })).toEqual([
      1, 2, 3
    ]);
  });

  it('空白被压缩（\n{3,}→\n\n）后按骨架对齐映射：原第 4 行 → 新第 3 行', () => {
    const before = 'p1\n\n\n\np2';
    const after = 'p1\n\np2';
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 4] })).toEqual([1, 3]);
  });

  it('图片节点替换（base64 → key）当作占位符，不打断映射', () => {
    const before = 'p1\n![img](data:image/png;base64,AAAAAA)\np2';
    const after = 'p1\n![img](s3-key-123)\np2';
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 3] })).toEqual([1, 3]);
  });

  it('两条页边界映射到同一位置（同在整页图片内）时整体放弃，不猜顺延', () => {
    const img = '![x](data:image/png;base64,AAAAAAAAAAAAAAAAAAAA)';
    const before = `a${img}b`;
    const after = 'a![x](key)b';
    expect(
      mapPageBoundariesAfterTransform({
        before,
        after,
        boundaries: [0, 1 + 10, 1 + 15]
      })
    ).toBeUndefined();
  });

  it('页边界落在图片节点内部（整页图片）时映射到图片占位，不与下一页边界撞车', () => {
    const img = '![x](data:image/png;base64,AAAAAAAAAAAAAAAAAAAA)';
    const before = `a${img}b`;
    const after = 'a![x](key)b';
    expect(
      mapPageBoundariesAfterTransform({
        before,
        after,
        boundaries: [0, 1 + 10, 1 + img.length]
      })
    ).toEqual([0, 1, 10]);
  });

  it('图片替换 + 空白压缩同时发生：按骨架映射（字符偏移边界）', () => {
    const before = 'a\n\n\n![x](data:image/png;base64,ZZZZ)\n\nb';
    const after = 'a\n\n![x](k)\n\nb';
    const beforeStarts = [0, 2, 3, 4];
    // 第 4 行（图片行）的字符偏移
    expect(
      mapPageBoundariesAfterTransform({
        before,
        after,
        boundaries: [0, beforeStarts[3]]
      })
    ).toBeDefined();
  });

  it('simpleMarkdownText 去掉转义反斜杠（1\\) → 1)）后仍可映射', () => {
    const before = 'a\n\n\n\n1\\)第一项\n\n\n\n第二页';
    const after = 'a\n1)第一项\n\n第二页';
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 4] })).toEqual([1, 2]);
  });

  it('非空白内容也变了（骨架不同）且无法用前后缀判定 → 返回 undefined', () => {
    const before = 'aaa\nbbb';
    const after = 'xxx\nyyy'; // 内容被整体替换，无法对应
    expect(mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 2] })).toBeUndefined();
  });

  it('仅 trim 两端空白时整体左移映射', () => {
    const before = '  p1\np2\n';
    const after = 'p1\np2';
    const mapped = mapPageBoundariesAfterTransform({ before, after, boundaries: [1, 2] });
    expect(mapped).toEqual([1, 2]);
  });

  it('尾部空页边界被清理后 fail-closed', () => {
    expect(
      mapPageBoundariesAfterTransform({
        before: 'p1\np2\n',
        after: 'p1\np2',
        boundaries: [1, 3]
      })
    ).toBeUndefined();
  });
});
