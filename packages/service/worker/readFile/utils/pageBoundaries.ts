import type { ReadFileResponse } from '../type';

/**
 * 由后处理结果里的「逐页正文起点」直接产出 pageBoundaries（0-based 字符偏移，首元素 0）。
 *
 * 页来源来自 postprocess 的逐页行模型（精确），不再用探针去原文里猜页首。
 * 任一页缺失（空页、整页被裁）或非严格递增 → 整体放弃（不插值、不猜）。
 */
export const buildPageBoundariesFromPageStarts = (
  pageStarts: Array<number | undefined>
): ReadFileResponse['pageBoundaries'] => {
  if (pageStarts.length === 0) return undefined;
  if (pageStarts.some((value) => value === undefined)) return undefined;
  const values = pageStarts as number[];
  if (values[0] !== 0) return undefined;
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
