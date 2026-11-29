const DEFAULT_Y_AXIS_WIDTH = 60;
const Y_AXIS_TICK_MARGIN = 10;
const Y_AXIS_LEFT_PADDING = 8;

const cleanFloat = (value: number): number => Number(value.toPrecision(12));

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
 * 复现 Recharts 默认 5 刻度 nice 步长计算（0.05 / 0.1 阶梯网格），
 * 确保如 9600 实际向上取整为 10000 或跨零点补齐刻度时不会漏估最长标签。
 */
const buildNiceYAxisTicks = ({
  min,
  max,
  allowDecimals
}: {
  min: number;
  max: number;
  allowDecimals: boolean;
}): number[] => {
  const domainMin = Math.min(0, min);
  const domainMax = Math.max(0, max);
  const span = domainMax - domainMin;
  if (!Number.isFinite(span) || span <= 0) return [0, 1, 2, 3, 4];

  const roughStep = span / 4;
  const digitCount = Math.floor(Math.log10(roughStep)) + 1;
  const scale = 10 ** digitCount;
  if (!Number.isFinite(scale) || scale <= 0) return [domainMin, domainMax];

  const stepRatioScale = digitCount !== 1 ? 0.05 : 0.1;
  const baseRatio = Math.ceil(roughStep / scale / stepRatioScale - 1e-12);

  let step = 0;
  let tickMin = 0;
  for (let correction = 0; correction < 20; correction++) {
    step = cleanFloat((baseRatio + correction) * stepRatioScale * scale);
    if (!allowDecimals) {
      step = Math.max(1, Math.ceil(step));
    }
    tickMin = cleanFloat(Math.floor(domainMin / step + 1e-12) * step);
    if (cleanFloat(tickMin + 4 * step) >= domainMax - 1e-12) break;
  }

  return [0, 1, 2, 3, 4].map((index) => cleanFloat(tickMin + index * step));
};

/**
 * 按当前数据值域与刻度格式化函数计算 Y 轴安全宽度，防止大数值或带单位标签被 SVG 左边界截断。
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

  const ticks = min <= max ? buildNiceYAxisTicks({ min, max, allowDecimals }) : [0, 1, 2, 3, 4];

  const maxLabelWidth = ticks.reduce(
    (acc, tick) => Math.max(acc, estimateTickLabelWidth(String(formatter(tick)))),
    0
  );

  return Math.max(minWidth, maxLabelWidth + tickMargin + Y_AXIS_LEFT_PADDING);
};
