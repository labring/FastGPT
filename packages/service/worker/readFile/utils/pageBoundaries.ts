import type { ReadFileResponse } from '../type';

/** 归一化：只保留字母数字（NFKC + 小写），并记录每个归一化字符在原串中的偏移。 */
const normalizeWithMap = (text: string): { norm: string; map: number[] } => {
  const chars: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const folded = text[i].normalize('NFKC').toLowerCase();
    for (const ch of folded) {
      if (/[\p{L}\p{N}]/u.test(ch)) {
        chars.push(ch);
        map.push(i);
      }
    }
  }
  return { norm: chars.join(''), map };
};

// 探针长度与最小长度（归一化字符数）；页首常是页眉/页码（rawText 后处理已剔除、
// 页文本锚点仍取自后处理前的 page.text），归一化失配时依次跳过前缀重试。
const PROBE_LEN = 40;
const PROBE_MIN = 8;
const PROBE_SKIP_PREFIX = [0, 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64];

/**
 * 从内置解析结果（rawText + 每页文本）推导 pageBoundaries（字符偏移，0-based，首元素 0）。
 *
 * 做法：逐页取归一化后的 40 字作锚点（页首失配时按 PROBE_SKIP_PREFIX 跳过页眉重试），
 * 在归一化 rawText 中顺序查找。**任一页找不到锚点就返回 undefined** —— 不插值、不用前页
 * 偏移硬凑（如第 2 页为空白页时，硬加 1 会把第 1 页正文全划给第 2 页）。宁可不显示页码。
 */
export const buildPageBoundaries = (
  rawText: string,
  pageTexts: string[]
): ReadFileResponse['pageBoundaries'] => {
  const pages = pageTexts.length;
  if (!rawText || pages === 0) return undefined;
  const { norm, map } = normalizeWithMap(rawText);
  if (!norm) return undefined;

  const found: (number | undefined)[] = new Array(pages).fill(undefined);
  let cursor = 0;
  for (let i = 0; i < pages; i++) {
    const normPage = normalizeWithMap(pageTexts[i] || '').norm;
    for (const skip of PROBE_SKIP_PREFIX) {
      const probe = normPage.slice(skip, skip + PROBE_LEN);
      if (probe.length < PROBE_MIN) continue;
      const at = norm.indexOf(probe, cursor);
      if (at < 0) continue;
      found[i] = map[at];
      cursor = at + probe.length;
      break;
    }
  }

  // 任一页没有定位到锚点 → 整份边界不可信，直接放弃（不插值，不猜）。
  if (found.some((v) => v === undefined)) return undefined;
  const values = found as number[];
  // 文档第一页起点固定为 0（锚点可能因跳过页眉前缀而略过开头）；其余必须严格递增（不满足就放弃，不硬修）。
  values[0] = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] <= values[i - 1]) return undefined;
  }
  return values;
};

/** OFD：pageMarkdowns 以 '\n\n' 拼接，边界可直接累加得出（精确）。
 * 空页（无文本）同样占位：offset += 0 + 2，序列仍严格递增，满足下游契约；
 * 一旦出现重复/乱序 offset，下游 normalize 会整体拒绝（fail-closed）。 */
export const boundariesFromJoinedPages = (pageMarkdowns: string[]): number[] | undefined => {
  if (pageMarkdowns.length === 0) return undefined;
  const out: number[] = [];
  let offset = 0;
  for (const page of pageMarkdowns) {
    out.push(offset);
    offset += page.length + 2; // '\n\n'
  }
  return out;
};
