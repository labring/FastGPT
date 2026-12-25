import { describe, expect, it } from 'vitest';
import { normalizePageBoundaries } from '../../../../../service/core/dataset/pageRange';
import { CustomPdfParseResponseSchema } from '../../../../../service/common/file/read/customPdf';

describe('normalizePageBoundaries', () => {
  it('接受 0-based 字符偏移边界（首元素 0）', () => {
    expect(normalizePageBoundaries([0, 10, 20])).toEqual([0, 10, 20]);
  });

  it('接受 1-based 行号边界（首元素 1）', () => {
    expect(normalizePageBoundaries([1, 10, 20])).toEqual([1, 10, 20]);
  });

  it('非法输入整体放弃', () => {
    expect(normalizePageBoundaries([0, -1, 20])).toBeUndefined();
    expect(normalizePageBoundaries([0, 10, 10])).toBeUndefined();
    expect(normalizePageBoundaries([2, 10])).toBeUndefined();
    expect(normalizePageBoundaries([])).toBeUndefined();
    expect(normalizePageBoundaries('1,10')).toBeUndefined();
    expect(normalizePageBoundaries(null)).toBeUndefined();
  });
});

describe('CustomPdfParseResponseSchema.page_boundaries（可选字段宽松解析）', () => {
  it('非法边界（如 [1, null]）整体降级为 undefined，正文仍通过', () => {
    const parsed = CustomPdfParseResponseSchema.parse({
      pages: 2,
      markdown: '# hello',
      page_boundaries: [1, null]
    });
    expect(parsed.page_boundaries).toBeUndefined();
    expect(parsed.markdown).toBe('# hello');
  });

  it('合法边界保留', () => {
    const parsed = CustomPdfParseResponseSchema.parse({
      pages: 2,
      markdown: '# hello',
      page_boundaries: [1, 4]
    });
    expect(parsed.page_boundaries).toEqual([1, 4]);
  });

  it('页数与边界数量不一致时丢弃边界，保留正文', () => {
    expect(
      CustomPdfParseResponseSchema.parse({
        pages: 3,
        markdown: '# hello',
        page_boundaries: [1, 4]
      })
    ).toEqual({ pages: 3, markdown: '# hello', page_boundaries: undefined });

    expect(
      CustomPdfParseResponseSchema.parse({
        pages: 2,
        markdown: '# hello',
        page_boundaries: [1, 4, 8]
      })
    ).toEqual({ pages: 2, markdown: '# hello', page_boundaries: undefined });
  });
});
