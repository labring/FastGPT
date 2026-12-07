import { describe, expect, it } from 'vitest';
import { countVisibleOverflowItems } from '@fastgpt/web/hooks/useOverflowCount';

describe('countVisibleOverflowItems', () => {
  it('fits all items or reserves overflow badge space according to minVisible and gaps', () => {
    // 全部放下时不折叠；0 宽/未测量时兜底返回全量。
    expect(
      countVisibleOverflowItems({
        itemWidths: [60, 60, 60],
        overflowWidth: 30,
        containerWidth: 240
      })
    ).toBe(3);
    expect(
      countVisibleOverflowItems({ itemWidths: [0, 60], overflowWidth: 30, containerWidth: 240 })
    ).toBe(2);

    // 4 部门内联测宽（gapPx=0，badge 间距 4px，minVisible=1）：70+68+78+4+26=246 > 240 -> 干净折为 2 项 +2。
    expect(
      countVisibleOverflowItems({
        itemWidths: [70, 68, 78, 78],
        overflowWidth: 26,
        containerWidth: 240,
        gapPx: 0,
        overflowGapPx: 4,
        minVisible: 1
      })
    ).toBe(2);
    // 首项已超宽时仍受 minVisible=1 约束保留首项省略显示。
    expect(
      countVisibleOverflowItems({
        itemWidths: [250, 80],
        overflowWidth: 26,
        containerWidth: 240,
        gapPx: 0,
        overflowGapPx: 4,
        minVisible: 1
      })
    ).toBe(1);

    // TagCommon 默认规则：多选放不下首项退为 0，单选保留 1；TagDisplayList 显式 minVisible=0 单选也退为 0。
    expect(
      countVisibleOverflowItems({ itemWidths: [80, 80], overflowWidth: 30, containerWidth: 60 })
    ).toBe(0);
    expect(
      countVisibleOverflowItems({ itemWidths: [80], overflowWidth: 30, containerWidth: 60 })
    ).toBe(1);
    expect(
      countVisibleOverflowItems({
        itemWidths: [80],
        overflowWidth: 30,
        containerWidth: 60,
        minVisible: 0
      })
    ).toBe(0);
  });
});
