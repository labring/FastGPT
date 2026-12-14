/**
 * 分块 → 原始文件页码的换算（IPD 1154869）。
 *
 * 数据来源：
 * - 分块级 `metadata.startLine` / `metadata.endLine`：分块文本在解析 markdown 中的
 *   1-based 行区间，由智能分块服务（pdf2text `/v1/chunk`）随 chunk 返回；
 *   字符对齐路径给 `metadata.startChar` / `metadata.endChar`（0-based，endChar 排他）。
 * - 文件级 `collection.metadata.pageBoundaries`：每页在 markdown 中的起始位置，
 *   首元素 0 = 字符偏移（0-based），1 = 行号（1-based）；仅 `pagingStatus === 'done'` 可用。
 *
 * 本模块只放纯函数：FastGPT 开源 app 与 agent-builder backend 共用这一份实现。
 */

/** 分块级页码元数据字段。分块内容被编辑后这些字段失效，需要一并清除。 */
export const DATA_PAGE_METADATA_KEYS = ['startLine', 'endLine', 'startChar', 'endChar'] as const;

/** `metadata` 是 `Object` 列，历史数据可能是任意值；只认对象。 */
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

/** 从 collection.metadata 读出可用页码换算的边界；`pagingStatus` 非 done 一律不返回。 */
export const getCollectionPageBoundaries = (metadata: unknown): number[] | undefined => {
  const record = asRecord(metadata);
  if (!record || record.pagingStatus !== 'done') return undefined;
  return normalizePageBoundaries(record.pageBoundaries);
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

  // 字符偏移边界下 endChar 是排他偏移（块结束后的第一个字符位置，与 pdf2text
  // /v1/chunk 的 end_char 一致）：换页判定用「块最后一个字符」（end-1），否则块恰好
  // 结束于某页最后一个字符时会被误判为跨页（多算一页）。行号边界下 endLine 是
  // 1-based 含行号，直接判定。
  const endInclusive = charUnit ? end - 1 : end;
  // 最后一页没有右边界：结束位置超过最后一条边界时仍归属该页。
  const pageStart = pageOfLine(boundaries, start);
  const pageEnd = Math.max(pageStart, pageOfLine(boundaries, endInclusive));
  return { pageStart, pageEnd };
};

/** 从分块 `metadata` 读取区间：优先字符偏移（0-based），其次行号。 */
export const getDataPageLines = (
  metadata: unknown
): { startLine?: number; endLine?: number; startChar?: number; endChar?: number } => {
  const record = asRecord(metadata);
  if (!record) return {};
  return {
    startLine: asLineNo(record.startLine),
    endLine: asLineNo(record.endLine),
    startChar: asOffset(record.startChar),
    endChar: asOffset(record.endChar)
  };
};
