import type { ECharts, List, TooltipComponentFormatterCallbackParams } from 'echarts';

type EChartsModule = typeof import('echarts');

export const glSeriesWithHtmlTooltip = ['bar3D', 'line3D', 'scatter3D', 'surface', 'map3D'];

// GL 的默认提示会拼接 HTML。按 ECharts 已解析的维度顺序取值，不把辅助列拼入提示。
const formatGlTooltip = (
  { format, time }: EChartsModule,
  { data, index }: { data: List; index: number }
) => {
  const selected = data.mapDimensionsAll('tooltip');
  const dimensions = selected.length ? selected : data.dimensions;
  const rows = [data.hostModel.option.name, data.getName(index)];
  for (const dimension of dimensions) {
    const info = data.getDimensionInfo(dimension);
    if (!info || info.isCalculationCoord || info.otherDims?.tooltip === false) continue;
    const value = data.get(dimension, index);
    const label =
      info.type === 'ordinal'
        ? (info.ordinalMeta?.categories[Number(value)] ?? value)
        : info.type === 'time' && Number.isFinite(value)
          ? time.format(value, '{yyyy}/{MM}/{dd} {HH}:{mm}:{ss}', false)
          : format.addCommas(value);
    rows.push(`${info.displayName ?? dimension}: ${label}`);
  }
  return rows.filter(Boolean).join('\n');
};

type PostUpdate = Parameters<EChartsModule['registerPostUpdate']>[0];
const updates = new WeakMap<ReturnType<ECharts['getZr']>, PostUpdate>();

// ECharts.use 会去重。全局更新回调仅转发给当前 Markdown 图表。
const installTooltips = ({ registerPostUpdate }: Pick<EChartsModule, 'registerPostUpdate'>) => {
  registerPostUpdate((model, api) => updates.get(api.getZr())?.(model, api));
};

export const bindChartTooltips = (
  echarts: EChartsModule,
  { chart, requiresGl }: { chart: ECharts; requiresGl: boolean }
) => {
  let useUTC = false;
  echarts.use(installTooltips);
  updates.set(chart.getZr(), (model) => {
    // 在 media 和 timeline 合并后读取时区，避免每次悬停都复制整份配置。
    useUTC = model.get('useUTC') === true;
    if (!requiresGl) return;
    model.eachSeries((series) => {
      if (!glSeriesWithHtmlTooltip.includes(series.subType)) return;
      series.formatTooltip = (index) => formatGlTooltip(echarts, { data: series.getData(), index });
    });
  });

  // 沿用 ECharts 的时间轴与多系列模板替换顺序，画布直接使用原字符。
  return (template: string) => (params: TooltipComponentFormatterCallbackParams) => {
    const first = Array.isArray(params) ? params[0] : params;
    const pattern =
      first &&
      'axisType' in first &&
      typeof first.axisType === 'string' &&
      first.axisType.includes('time') &&
      'axisValue' in first
        ? echarts.time.format(first.axisValue, template, useUTC)
        : template;
    return echarts.format.formatTpl(pattern, params, false);
  };
};
