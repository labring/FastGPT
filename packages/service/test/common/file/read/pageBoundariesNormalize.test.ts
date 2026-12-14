import { describe, expect, it } from 'vitest';
import { normalizePageBoundaries } from '../../../../../service/common/file/read/customPdf';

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
