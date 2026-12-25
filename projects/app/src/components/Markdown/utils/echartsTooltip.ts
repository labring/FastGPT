import type { ECharts, List } from 'echarts';

type EChartsModule = typeof import('echarts');

export const glSeriesWithHtmlTooltip = ['bar3D', 'line3D', 'scatter3D', 'surface', 'map3D'];

// GL 的默认提示会拼接 HTML。按 ECharts 已解析的维度顺序取值，不把辅助列拼入提示。
export const formatGlTooltip = (data: List, index: number) => {
  const selected = data.mapDimensionsAll('tooltip');
  const dimensions = selected.length ? selected : data.dimensions;
  const rows = [data.hostModel.option.name, data.getName(index)];
  for (const dimension of dimensions) {
    const info = data.getDimensionInfo(dimension);
    if (!info || info.isCalculationCoord || info.otherDims?.tooltip === false) continue;
    const value = data.get(dimension, index);
    const label = typeof value === 'number' ? info.ordinalMeta?.categories[value] : undefined;
    rows.push(`${info.displayName ?? dimension}: ${label ?? value}`);
  }
  return rows.filter(Boolean).join('\n');
};

const glCharts = new WeakSet<ReturnType<ECharts['getZr']>>();

// use 按安装函数去重。只替换当前 Markdown 图表的系列默认提示，保留 ECharts 原生模板优先级。
const installGlTooltips = ({ registerPostUpdate }: Pick<EChartsModule, 'registerPostUpdate'>) => {
  registerPostUpdate((model, api) => {
    if (!glCharts.has(api.getZr())) return;
    model.eachSeries((series) => {
      if (!glSeriesWithHtmlTooltip.includes(series.subType)) return;
      series.formatTooltip = (index) => formatGlTooltip(series.getData(), index);
    });
  });
};

export const enableGlTooltips = (echarts: EChartsModule, chart: ECharts) => {
  glCharts.add(chart.getZr());
  echarts.use(installGlTooltips);
};
