import { getNiceTickValues } from 'recharts-scale';

const DEFAULT_Y_AXIS_WIDTH = 60;
const DEFAULT_Y_AXIS_TICK_COUNT = 5;
const Y_AXIS_TICK_MARGIN = 10;
const Y_AXIS_LEFT_PADDING = 8;

/**
 * 估算 12px font-weight 500 刻度文本的视觉像素宽度上界。
 * 区分窄标点、窄字母、宽字母与非 ASCII 字符，避免按均宽低估导致 SVG 左侧裁切。
 */
const estimateTickLabelWidth = (text: string): number => {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x7f) {
      width += 12.5;
    } else if (/[.,:;'| ]/.test(ch)) {
      width += 4.5;
    } else if (/[ilItfjr]/.test(ch)) {
      width += 5;
    } else if (/[mwMW%@]/.test(ch)) {
      width += 11;
    } else {
      width += 8;
    }
  }
  return Math.ceil(width);
};

/**
 * 复用 Recharts 内部 `recharts-scale` 的 `getNiceTickValues` 计算实际刻度，
 * 并按刻度格式化结果估算 Y 轴安全宽度，防止大数值或带单位标签被 SVG 左边界截断。
 *
 * - 未指定 `minWidth` 时保持 Recharts 默认 60px 下限，避免影响存量紧凑图表布局
 * - 指定 `minWidth` 时作为最小下限，标签更宽时自动撑开
 */
export const computeYAxisWidth = ({
  data,
  dataKeys,
  formatter,
  allowDecimals = true,
  minWidth = DEFAULT_Y_AXIS_WIDTH,
  tickMargin = Y_AXIS_TICK_MARGIN
}: {
  data: ReadonlyArray<Record<string, unknown>>;
  dataKeys: ReadonlyArray<string>;
  formatter: (value: number) => string;
  allowDecimals?: boolean;
  minWidth?: number;
  tickMargin?: number;
}): number => {
  let min = Infinity;
  let max = -Infinity;

  for (const row of data) {
    for (const key of dataKeys) {
      const value = row[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        if (value < min) min = value;
        if (value > max) max = value;
      }
    }
  }

  // 对齐 Recharts `<YAxis />` 默认 `domain={[0, 'auto']}` 与默认 5 刻度规则。
  const domain: [number, number] = min <= max ? [Math.min(0, min), max] : [0, 0];
  const ticks = getNiceTickValues(domain, DEFAULT_Y_AXIS_TICK_COUNT, allowDecimals);

  const maxLabelWidth = ticks.reduce(
    (acc, tick) => Math.max(acc, estimateTickLabelWidth(String(formatter(tick)))),
    0
  );

  return Math.max(minWidth, maxLabelWidth + tickMargin + Y_AXIS_LEFT_PADDING);
};
