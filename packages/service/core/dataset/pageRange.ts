/**
 * 分块 → 原始文件页码。
 *
 * 数据来源（页码口径以解析服务的 page_boundaries 为准）：
 * - 文件级 `collection.systemPageInfo.boundaries`：`/v1/pdfparse` 返回的每页在 markdown 中的
 *   起始位置（首元素 0 = 字符偏移 0-based，1 = 行号 1-based）；仅 `systemPageInfo.status === 'done'` 可用。
 * - 分块级（写入时定稿）：智能分块服务（外部 `/v1/chunk` 接口）
 *   在请求带 `page_boundaries` 时直接返回每块的 `page_start/page_end`，落到
 *   `systemPageRange.pageStart/pageEnd`；普通分块（auto/custom）由本模块 `locateChunksInText`
 *   定位字符区间后用同一算法换算。
 * - 旧定位数据：`systemPageRange.startLine/endLine/startChar/endChar` + `boundaries` 的读时
 *   换算（`resolvePageRange`）继续保留。
 *
 * 本模块只放纯函数，便于跨端复用与单测。
 */

import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';

export type DataPageRangeMeta = DatasetDataSystemPageRange;

/** 系统页码字段可能来自历史文档；只认普通对象。 */
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** 行号只认正整数（1-based）。 */
const asLineNo = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/** 字符偏移（0-based）：允许 0。 */
const asOffset = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

/** 读取系统字段；用户 metadata 不参与页码判定。 */
const getDataPageRangeRecord = (systemPageRange: unknown): Record<string, unknown> | undefined =>
  asRecord(systemPageRange);

/**
 * 归一化 `page_boundaries`：只保留非负整数且严格升序的元素。
 * 首元素须为 0（字符偏移）或 1（行号）；任一元素非法则整体弃用（跳过元素会让后续页索引前移，页码静默错位）。
 */
export const normalizePageBoundaries = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const boundaries: number[] = [];
  for (const item of value) {
    const n = asOffset(item);
    if (n === undefined) return undefined;
    if (boundaries.length > 0 && n <= boundaries[boundaries.length - 1]) return undefined;
    boundaries.push(n);
  }
  if (boundaries.length === 0 || (boundaries[0] !== 0 && boundaries[0] !== 1)) return undefined;
  return boundaries;
};

/** 从 collection.systemPageInfo 读出可用页码换算的边界；非 done 一律不返回。 */
export const getCollectionPageBoundaries = (systemPageInfo: unknown): number[] | undefined => {
  const record = asRecord(systemPageInfo);
  if (!record || record.status !== 'done') return undefined;
  return normalizePageBoundaries(record.boundaries);
};

/**
 * 位置 → 页码（1-based）：返回最后一个「起始位置 ≤ line」的页。
 * `boundaries` 已归一化为升序且首元素为 0/1，因此落在首行之前时返回第 1 页。
 */
const pageOfLine = (boundaries: number[], line: number): number => {
  let low = 0;
  let high = boundaries.length - 1;
  let page = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (boundaries[mid] <= line) {
      page = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return page + 1;
};

/**
 * 分块区间 → 原始文件页码区间（1-based 闭区间，跨页给区间）。
 * 任一输入缺失/非法时返回 `null`（UI 不渲染）。
 */
export const resolvePageRange = ({
  pageBoundaries,
  startLine,
  endLine,
  startChar,
  endChar
}: {
  pageBoundaries: unknown;
  startLine?: unknown;
  endLine?: unknown;
  startChar?: unknown;
  endChar?: unknown;
}): { pageStart: number; pageEnd: number } | null => {
  // 调用方可能传入已归一化的边界；归一化对该输入幂等，故不区分两种形态。
  const boundaries = normalizePageBoundaries(pageBoundaries);
  if (!boundaries) return null;

  // 单位配对：首元素 0 = 字符偏移边界，1 = 行号边界。
  // 分块侧必须给同单位的区间（字符边界配 startChar/endChar，行号边界配 startLine/endLine）；
  // 混用会静默算错页码（行号远小于字符偏移 → 全部落到第 1 页），不匹配直接返回 null。
  const charUnit = boundaries[0] === 0;
  const start = charUnit ? asOffset(startChar) : asLineNo(startLine);
  const end = charUnit ? asOffset(endChar) : asLineNo(endLine);
  if (start === undefined || end === undefined || end < start) return null;

  // 字符偏移边界下 endChar 是排他偏移（块结束后的第一个字符位置）：换页判定用「块最后一个字符」（end-1），否则块恰好
  // 结束于某页最后一个字符时会被误判为跨页（多算一页）。行号边界下 endLine 是
  // 1-based 含行号，直接判定。
  const endInclusive = charUnit ? end - 1 : end;
  // 最后一页没有右边界：结束位置超过最后一条边界时仍归属该页。
  const pageStart = pageOfLine(boundaries, start);
  const pageEnd = Math.max(pageStart, pageOfLine(boundaries, endInclusive));
  return { pageStart, pageEnd };
};

/** 从系统页码字段读取区间：优先字符偏移（0-based），其次行号。 */
export const getDataPageLines = (
  systemPageRange: unknown
): { startLine?: number; endLine?: number; startChar?: number; endChar?: number } => {
  const record = getDataPageRangeRecord(systemPageRange);
  if (!record) return {};
  return {
    startLine: asLineNo(record.startLine),
    endLine: asLineNo(record.endLine),
    startChar: asOffset(record.startChar),
    endChar: asOffset(record.endChar)
  };
};

/** 分块自带页码（写入时定稿，1-based 闭区间）；没有或非法返回 null。 */
export const getDataPageRange = (
  systemPageRange: unknown
): { pageStart: number; pageEnd: number } | null => {
  const record = getDataPageRangeRecord(systemPageRange);
  if (!record) return null;
  const pageStart = asLineNo(record.pageStart);
  const pageEnd = asLineNo(record.pageEnd);
  if (pageStart === undefined || pageEnd === undefined || pageEnd < pageStart) return null;
  return { pageStart, pageEnd };
};

/** 每行首字符的偏移（0-based）：第 N 行（1-based）的起点 = lineStarts[N-1]。 */
export const getLineStartOffsets = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
};

/** 字符偏移 → 1-based 行号。 */
export const lineOfOffset = (lineStarts: number[], offset: number): number => {
  let low = 0;
  let high = lineStarts.length - 1;
  let line = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= offset) {
      line = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return line + 1;
};

/**
 * 按 `simpleText` 的同一规则归一化文本，并给出每个归一化字符在原文中的索引。
 *
 * 普通分块的 chunk 文本是 `splitText2Chunks` 末尾 `simpleText()` 之后的结果（trim、
 * \r\n→\n、\n{3,}→\n\n、行内空白压缩、控制字符→空格），回到原文定位必须做同样的归一化。
 */
export const normalizeWithOffsets = (raw: string): { text: string; offsets: number[] } => {
  // 1) 统一换行：\r\n / \r → \n（记录每个归一化字符的原文索引）
  const chars: string[] = [];
  const charOffsets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\r') {
      if (raw[i + 1] === '\n') i++;
      chars.push('\n');
      charOffsets.push(i);
    } else {
      chars.push(ch);
      charOffsets.push(i);
    }
  }

  // 2) trim 两端空白
  let start = 0;
  let end = chars.length;
  while (start < end && /\s/.test(chars[start])) start++;
  while (end > start && /\s/.test(chars[end - 1])) end--;

  // 3) \n{3,} → \n\n；行内连续空白压缩；控制字符 → 空格
  const out: string[] = [];
  const offsets: number[] = [];
  let i = start;
  while (i < end) {
    const ch = chars[i];

    if (ch === '\n') {
      let j = i;
      while (j < end && chars[j] === '\n') j++;
      const run = j - i;
      if (run >= 3) {
        out.push('\n', '\n');
        offsets.push(charOffsets[i], charOffsets[i + 1]);
      } else {
        for (let k = 0; k < run; k++) {
          out.push('\n');
          offsets.push(charOffsets[i + k]);
        }
      }
      i = j;
      continue;
    }

    if (chars[i].charCodeAt(0) <= 8) {
      out.push(' ');
      offsets.push(charOffsets[i]);
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      let j = i;
      while (j < end && chars[j] !== '\n' && /\s/.test(chars[j])) j++;
      const run = j - i;
      const prevIsNonSpace = i > start && !/\s/.test(chars[i - 1]);
      const nextIsNonSpace = j < end && !/\s/.test(chars[j]);
      if (run >= 2 && prevIsNonSpace && nextIsNonSpace) {
        out.push(' ');
        offsets.push(charOffsets[i]);
      } else {
        for (let k = 0; k < run; k++) {
          out.push(chars[i + k]);
          offsets.push(charOffsets[i + k]);
        }
      }
      i = j;
      continue;
    }

    out.push(ch);
    offsets.push(charOffsets[i]);
    i++;
  }
  return { text: out.join(''), offsets };
};

/**
 * 在原文中顺序定位普通分块的字符区间 [startChar, endChar)（endChar 排他）。
 *
 * 在 `normalizeWithOffsets(rawText)` 上匹配（与 chunk 文本同规则归一化），命中后映射回
 * 原文偏移。分块可与上一块重叠（chunk 训练 overlapRatio>0），所以从上一块起点继续找。
 *
 * `splitText2Chunks` 会给块首拼上祖先标题链 / 表头前缀（`fullTitle`），原文里前缀与正文
 * 并不相邻 → 直接匹配失败时逐行去掉块首前缀再找正文（取能匹配到的最长剩余文本）。
 * 定位失败的块返回 undefined（fail-closed：该块不显示页码）。
 */
export const locateChunksInText = (
  rawText: string,
  chunks: string[]
): Array<{ startChar: number; endChar: number } | undefined> => {
  if (chunks.length === 0) return [];
  const { text, offsets } = normalizeWithOffsets(rawText);

  const findChunkRange = (
    chunk: string,
    searchFrom: number
  ): { idx: number; len: number } | undefined => {
    const direct = text.indexOf(chunk, searchFrom);
    if (direct >= 0) return { idx: direct, len: chunk.length };

    // 标题链/表头前缀：逐行剥掉块首后重试（先 1 行、再 2 行…，优先保留更多上下文）
    const lines = chunk.split('\n');
    for (let k = 1; k < lines.length; k++) {
      const candidate = lines.slice(k).join('\n').trim();
      if (candidate.length < 8) break;
      const idx = text.indexOf(candidate, searchFrom);
      if (idx >= 0) return { idx, len: candidate.length };
    }
    return undefined;
  };

  const spans: Array<{ startChar: number; endChar: number } | undefined> = [];
  let searchFrom = 0;
  for (const chunk of chunks) {
    if (!chunk) {
      spans.push(undefined);
      continue;
    }
    const hit = findChunkRange(chunk, searchFrom);
    if (!hit) {
      spans.push(undefined);
      continue;
    }
    spans.push({
      startChar: offsets[hit.idx],
      endChar: offsets[hit.idx + hit.len - 1] + 1
    });
    searchFrom = hit.idx + 1;
  }
  return spans;
};

/**
 * 字符区间 → 分块页码元数据（写入独立的系统字段）。
 * 同时写两套单位（startChar/endChar 0-based 排他；startLine/endLine 1-based 含）与最终页码。
 */
export const buildPageMetadataFromCharSpan = ({
  pageBoundaries,
  startChar,
  endChar,
  lineStarts
}: {
  pageBoundaries: number[];
  startChar: number;
  endChar: number;
  lineStarts: number[];
}): DataPageRangeMeta | undefined => {
  if (endChar <= startChar) return undefined;
  const startLine = lineOfOffset(lineStarts, startChar);
  const endLine = lineOfOffset(lineStarts, Math.max(startChar, endChar - 1));
  const range = resolvePageRange({ pageBoundaries, startChar, endChar, startLine, endLine });
  if (!range) return undefined;
  return {
    startChar,
    endChar,
    startLine,
    endLine,
    pageStart: range.pageStart,
    pageEnd: range.pageEnd
  };
};

/** 图片节点（Markdown `![alt](url)` 与 HTML `<img ...>`）：映射时视为单个占位符，不参与坐标比较。 */
const IMAGE_NODE_REGEX = /!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi;
const IMAGE_PLACEHOLDER = '\u0001';

/**
 * 生成“骨架”：把图片节点折叠成一个占位符、去掉所有空白后得到的字符串；
 * `positions[i]` = 骨架第 i 个字符在原文中的下标。
 *
 * 清洗（simpleMarkdownText）主要做空白规范化，图片转存则整段替换图片节点；两者都不会改变
 * 骨架 → 只要 before/after 骨架相同，就能把边界精确映射到新文本。
 */
type SkeletonImage = { start: number; end: number; skeletonIndex: number };

const buildMapSkeleton = (text: string): {
  skeleton: string;
  positions: number[];
  images: SkeletonImage[];
} => {
  const ranges: Array<[number, number]> = [];
  IMAGE_NODE_REGEX.lastIndex = 0;
  for (let m = IMAGE_NODE_REGEX.exec(text); m; m = IMAGE_NODE_REGEX.exec(text)) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  const positions: number[] = [];
  const chars: string[] = [];
  const images: SkeletonImage[] = [];
  let i = 0;
  let r = 0;
  while (i < text.length) {
    if (r < ranges.length && i === ranges[r][0]) {
      images.push({ start: ranges[r][0], end: ranges[r][1], skeletonIndex: chars.length });
      chars.push(IMAGE_PLACEHOLDER);
      positions.push(i);
      i = ranges[r][1];
      r++;
      continue;
    }
    const ch = text[i];
    // 反斜杠转义（`\)`→`)` 等）会被 simpleMarkdownText 去掉；骨架里同样忽略反斜杠，
    // 否则含转义的文档骨架不相等，边界会被误判为无法映射。
    if (ch !== '\\' && !/\s/.test(ch)) {
      chars.push(ch);
      positions.push(i);
    }
    i++;
  }
  return { skeleton: chars.join(''), positions, images };
};

/** 包含 offset 的图片节点（start <= offset < end）；没有返回 undefined。 */
const findImageContaining = (
  images: SkeletonImage[],
  offset: number
): SkeletonImage | undefined => {
  let low = 0;
  let high = images.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (images[mid].start <= offset) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (found < 0) return undefined;
  return offset < images[found].end ? images[found] : undefined;
};

/** 第一个 positions[i] >= offset 的 i（positions 严格递增）。 */
const lowerBound = (positions: number[], offset: number): number => {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (positions[mid] < offset) low = mid + 1;
    else high = mid;
  }
  return low;
};

/**
 * 文本经过清理/图片转存后（before → after），把原始 page_boundaries 映射到新文本坐标。
 *
 * 主路径：把图片节点当占位符、去掉空白后比较 before/after 的“骨架”，相同即可精确映射
 * （清洗只改空白、图片转存只换图片节点时都走这条）。
 * 兜底：骨架不同（如转义符被清理）时用「公共前缀 + 公共后缀 / trim 子串」判定，只支持单段修改；
 * 再不行返回 undefined（调用方整体丢弃边界，宁可不显示页码也不给错页码）。
 */
export const mapPageBoundariesAfterTransform = ({
  before,
  after,
  boundaries
}: {
  before: string;
  after: string;
  boundaries: unknown;
}): number[] | undefined => {
  const normalized = normalizePageBoundaries(boundaries);
  if (!normalized) return undefined;
  if (before === after) return normalized;

  // 尾部清理会删除原文最后的空行/空白。该空行的页边界位于 before.length，映射到
  // after.length 后会落入上一行，不能再代表一个真实页面，必须整体放弃边界。
  const isRemovedEofBoundary = (offset: number) =>
    offset === before.length && after.length < before.length;

  // ---- 主路径：骨架对齐（图片占位 + 去空白） ----
  const beforeSkeleton = buildMapSkeleton(before);
  const afterSkeleton = buildMapSkeleton(after);
  if (beforeSkeleton.skeleton === afterSkeleton.skeleton && beforeSkeleton.skeleton.length > 0) {
    const mapBySkeleton = (offset: number): number => {
      // 边界落在图片节点内部（常见于整页扫描图）时，映射到该图片占位符的位置。
      // 否则 lowerBound 会跳到图片之后的第一个骨架字符，和下一页边界重合 → 重复 → normalize
      // 整体拒绝 → 整份文档丢页码。
      const image = findImageContaining(beforeSkeleton.images, offset);
      if (image) return afterSkeleton.positions[image.skeletonIndex] ?? after.length;
      const k = lowerBound(beforeSkeleton.positions, offset);
      if (k >= afterSkeleton.positions.length) return after.length;
      return afterSkeleton.positions[k];
    };

    if (normalized[0] === 1) {
      const beforeStarts = getLineStartOffsets(before);
      const afterStarts = getLineStartOffsets(after);
      const mapped: number[] = [];
      for (const line of normalized) {
        const charOffset = beforeStarts[line - 1];
        if (charOffset === undefined) return undefined;
        if (isRemovedEofBoundary(charOffset)) return undefined;
        mapped.push(lineOfOffset(afterStarts, mapBySkeleton(charOffset)));
      }
      return normalizePageBoundaries(mapped);
    }

    const mapped: number[] = [];
    for (const offset of normalized) {
      if (isRemovedEofBoundary(offset)) return undefined;
      mapped.push(mapBySkeleton(offset));
    }
    return normalizePageBoundaries(mapped);
  }

  let p = 0;
  const maxP = Math.min(before.length, after.length);
  while (p < maxP && before[p] === after[p]) p++;
  let s = 0;
  const maxS = Math.min(before.length - p, after.length - p);
  while (s < maxS && before[before.length - 1 - s] === after[after.length - 1 - s]) {
    s++;
  }

  const beforeChangeStart = p;
  const beforeChangeEnd = before.length - s;
  const afterChangeEnd = after.length - s;

  // after 是 before 的连续子串（如仅 trim 两端空白）：整体左移 idx 即可映射
  const trimIdx = before.indexOf(after);
  const mapChar =
    trimIdx > 0
      ? (offset: number): number | undefined => {
          if (offset < trimIdx) return 0; // 落在被裁掉的前缀里 → 起点归 0
          if (offset <= trimIdx + after.length) return offset - trimIdx;
          return undefined;
        }
      : (offset: number): number | undefined => {
          if (offset < beforeChangeStart) return offset;
          if (offset >= beforeChangeEnd) return offset + (afterChangeEnd - beforeChangeEnd);
          return undefined;
        };

  // 行号边界（首元素 1）：before 行号 → before 字符偏移 → after 字符偏移 → after 行号
  if (normalized[0] === 1) {
    const beforeStarts = getLineStartOffsets(before);
    const afterStarts = getLineStartOffsets(after);
    const mapped: number[] = [];
    for (const line of normalized) {
      const charOffset = beforeStarts[line - 1];
      if (charOffset === undefined) return undefined;
      if (isRemovedEofBoundary(charOffset)) return undefined;
      const next = mapChar(charOffset);
      if (next === undefined) return undefined;
      mapped.push(lineOfOffset(afterStarts, next));
    }
    return normalizePageBoundaries(mapped);
  }

  // 字符偏移边界（首元素 0）
  const mapped: number[] = [];
  for (const offset of normalized) {
    if (isRemovedEofBoundary(offset)) return undefined;
    const next = mapChar(offset);
    if (next === undefined) return undefined;
    mapped.push(next);
  }
  return normalizePageBoundaries(mapped);
};
