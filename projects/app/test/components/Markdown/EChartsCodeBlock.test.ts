import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loaderState = vi.hoisted(() => ({
  events: [] as string[],
  init: vi.fn(),
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  glMode: 'resolve' as 'resolve' | 'reject' | 'deferred',
  glDeferred: null as {
    promise: Promise<Record<string, never>>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null
}));

const createDeferred = () => {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<Record<string, never>>((res, rej) => {
    resolve = () => res({});
    reject = rej;
  });
  return { promise, resolve, reject };
};

vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@chakra-ui/react', async () => {
  const { createElement } = await import('react');
  const Container = ({
    children,
    ref: _ref,
    ...rest
  }: {
    children?: React.ReactNode;
    ref?: unknown;
    className?: string;
  }) => createElement('div', { className: rest.className }, children);
  const Box = React.forwardRef<HTMLDivElement, { children?: React.ReactNode; className?: string }>(
    ({ children, className }, ref) => createElement('div', { ref, className }, children)
  );
  Box.displayName = 'MockBox';
  return {
    Box,
    HStack: Container,
    Skeleton: Container,
    IconButton: (props: { 'aria-label': string; onClick: () => void }) =>
      createElement('button', { 'aria-label': props['aria-label'], onClick: props.onClick })
  };
});
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({ useCopyData: () => ({ copyData: vi.fn() }) }));
vi.mock('@/components/Markdown/components/CodeBlockErrorCard', () => ({
  default: ({ title }: { title: string }) =>
    React.createElement('div', { 'data-testid': 'echarts-error-card' }, title)
}));

const echarts = await vi.importActual<typeof import('echarts')>('echarts');
vi.mock('echarts', () => ({
  ...echarts,
  init: (...args: unknown[]) => {
    loaderState.events.push('echarts:init');
    loaderState.init(...args);
    return {
      getZr: () => ({}),
      setOption: (...optArgs: unknown[]) => {
        loaderState.events.push('echarts:setOption');
        loaderState.setOption(...optArgs);
      },
      resize: loaderState.resize,
      dispose: loaderState.dispose,
      getDataURL: vi.fn(() => 'data:image/png;base64,')
    };
  }
}));

const registerGlMock = () => {
  vi.doMock('echarts-gl', async () => {
    loaderState.events.push('gl:import-start');
    if (loaderState.glMode === 'reject') {
      throw new Error('gl chunk failed');
    }
    if (loaderState.glMode === 'deferred' && loaderState.glDeferred) {
      await loaderState.glDeferred.promise;
    }
    loaderState.events.push('gl:loaded');
    return {};
  });
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const BAR_2D_CODE = `{
  xAxis: { type: 'category', data: ['Mon', 'Tue'] },
  yAxis: { type: 'value' },
  series: [{ type: 'bar', data: [120, 200] }]
}`;

const BAR_3D_CODE = `{
  xAxis3D: { type: 'category', data: ['A'] },
  yAxis3D: { type: 'category', data: ['1'] },
  zAxis3D: { type: 'value' },
  grid3D: {},
  series: [{ type: 'bar3D', data: [[0, 0, 5]] }]
}`;

const TIMELINE_3D_CODE = `{
  baseOption: {
    grid3D: {},
    series: [{ type: 'surface', data: [] }]
  },
  options: []
}`;

const MEDIA_3D_CODE = `{
  baseOption: {
    tooltip: { trigger: 'axis' },
    xAxis: { type: 'category', data: ['Mon'] },
    yAxis: { type: 'value' },
    series: [
      { type: 'bar', name: 'West', data: [12] },
      { type: 'line', name: 'East', data: [78] }
    ]
  },
  media: [
    {
      query: { maxWidth: 600 },
      option: {
        grid3D: {},
        series: [{ type: 'bar3D', data: [[0, 0, 5]] }]
      }
    }
  ]
}`;

describe('EChartsCodeBlock', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.resetModules();
    loaderState.events = [];
    loaderState.init.mockClear();
    loaderState.setOption.mockClear();
    loaderState.resize.mockClear();
    loaderState.dispose.mockClear();
    loaderState.glMode = 'resolve';
    loaderState.glDeferred = null;

    const dom = new JSDOM();
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
  });

  const renderChart = async (code: string) => {
    const { default: EChartsCodeBlock } =
      await import('@/components/Markdown/components/EChartsCodeBlock');
    await act(async () => {
      root.render(React.createElement(EChartsCodeBlock, { code }));
      await flushMicrotasks();
    });
  };

  it('renders a standard 2D chart without waiting for or failing on echarts-gl', async () => {
    loaderState.glMode = 'reject';
    registerGlMock();
    await renderChart(BAR_2D_CODE);

    expect(loaderState.setOption).toHaveBeenCalledTimes(1);
    expect(loaderState.setOption.mock.calls[0][0]).not.toHaveProperty('tooltip');
    expect(loaderState.events).toEqual(['echarts:init', 'echarts:setOption']);
    expect(container.querySelector('[data-testid="echarts-error-card"]')).toBeNull();
  });

  it('preserves original characters in item tooltip text', async () => {
    const tooltip = { trigger: 'item', formatter: '{b}: {c} ms', renderMode: 'html' };
    const point = { name: 'R&D', value: 120 };
    await renderChart(JSON.stringify({ tooltip, series: [{ type: 'pie', data: [point] }] }));

    const actual = loaderState.setOption.mock.calls[0][0].tooltip;
    expect(actual).toMatchObject({ trigger: 'item', renderMode: 'richText' });
    expect(actual.formatter({ ...point, $vars: ['seriesName', 'name', 'value'] })).toBe(
      'R&D: 120 ms'
    );
  });

  it('formats time axis labels before substituting multiple series as text', async () => {
    await renderChart(`{
      useUTC: true,
      tooltip: { trigger: 'axis', formatter: '{yyyy}-{MM}-{dd} {a0}: {c0} / {a1}: {c1}' },
      xAxis: { type: 'time' }, yAxis: {},
      series: [{type:'line', data: [[0, 12]]}, {type:'line', data: [[0, 78]]}]
    }`);
    const { formatter } = loaderState.setOption.mock.calls[0][0].tooltip;
    const axis = { axisType: 'xAxis.time', axisValue: 0, $vars: ['seriesName', 'name', 'value'] };
    expect(
      formatter([
        { ...axis, seriesName: 'A&B', value: 12 },
        { ...axis, seriesName: 'C<D', value: 78 }
      ])
    ).toBe('1970-01-01 A&B: 12 / C<D: 78');
  });

  it('keeps richText across base, timeline and responsive tooltip options', async () => {
    const code = JSON.stringify({
      baseOption: {
        timeline: { data: [0, 1] },
        tooltip: { trigger: 'item' },
        series: [{ type: 'pie', data: [120, 200] }]
      },
      options: [{ tooltip: { show: false } }, { tooltip: [{ renderMode: 'auto' }] }],
      media: [
        { query: { maxWidth: 480 }, option: { tooltip: { renderMode: 'html' } } },
        { option: { tooltip: {} } }
      ]
    });

    await renderChart(code);

    const rich = { renderMode: 'richText' };
    expect(loaderState.setOption.mock.calls[0][0]).toMatchObject({
      baseOption: { tooltip: { trigger: 'item', ...rich } },
      options: [{ tooltip: { show: false, ...rich } }, { tooltip: [rich] }],
      media: [{ option: { tooltip: rich } }, { option: { tooltip: rich } }]
    });
  });

  it('keeps series and data item templates as text without rewriting dataset columns', async () => {
    const series = {
      type: 'pie',
      tooltip: { formatter: 'Series {b}' },
      data: [{ name: 'R&D', value: 120, tooltip: 'Point {b}' }]
    };
    const dataset = { source: [{ tooltip: 'Column' }] };
    await renderChart(JSON.stringify({ tooltip: {}, series, dataset }));

    const actual = loaderState.setOption.mock.calls[0][0];
    const point = { ...series.data[0], $vars: ['seriesName', 'name', 'value'] };
    expect(actual.series.tooltip.formatter(point)).toBe('Series R&D');
    expect(actual.series.data[0].tooltip.formatter(point)).toBe('Point R&D');
    expect(actual.dataset).toEqual(dataset);
  });

  it('shows the error card for nested tooltip arrays', async () => {
    await renderChart("{ tooltip: [[{}]], series: [{ type: 'pie', data: [120] }] }");

    expect(container.querySelector('[data-testid="echarts-error-card"]')).not.toBeNull();
    expect(loaderState.setOption).not.toHaveBeenCalled();
  });

  it('keeps the chart formatter when loading GL series', async () => {
    registerGlMock();
    await renderChart(`{
      tooltip: { formatter: 'Point {c}' },
      grid3D: {},
      series: [{ type: 'surface', data: [] }]
    }`);

    const { formatter } = loaderState.setOption.mock.calls[0][0].tooltip;
    expect(formatter({ value: [1, 2, 5], $vars: ['seriesName', 'name', 'value'] })).toBe(
      'Point 1,2,5'
    );
  });

  it.each([
    { tooltip: [2], lines: ['amount: 5'] },
    { tooltip: [2, 0], lines: ['amount: 5', 'x: 1'] },
    { tooltip: [4, 5, 6], lines: ['date: 2026/01/01 15:04:22', 'total: 12,500', 'missing: -'] }
  ])('shows only the selected GL dimensions in order ($tooltip)', async ({ tooltip, lines }) => {
    const { formatGlTooltip } = await import('@/components/Markdown/utils/echartsTooltip');
    const values = [[1, 2, 5, 9876, '2026-01-01 15:04:22', 12500, null]];
    const dimensions = echarts.helper.createDimensions(values, {
      dimensionsDefine: [
        'x',
        'y',
        'amount',
        'extra',
        { name: 'date', type: 'time' },
        'total',
        'missing'
      ],
      coordDimensions: ['x', 'y', 'z'],
      encodeDefine: { tooltip }
    });
    const data = new echarts.List(dimensions, new echarts.Model({ name: 'Sales' }));
    data.initData(values);

    expect(formatGlTooltip(echarts, { data, index: 0 })).toBe(['Sales', ...lines].join('\n'));
  });

  it('waits for echarts-gl registration before initializing a 3D chart', async () => {
    const deferred = createDeferred();
    loaderState.glMode = 'deferred';
    loaderState.glDeferred = deferred;
    registerGlMock();

    const { default: FreshEChartsCodeBlock } =
      await import('@/components/Markdown/components/EChartsCodeBlock');

    await act(async () => {
      root.render(React.createElement(FreshEChartsCodeBlock, { code: BAR_3D_CODE }));
      await flushMicrotasks();
    });

    // GL 扩展尚未加载完成前，绝不能提前 init/setOption 导致三维图空白
    expect(loaderState.events).toEqual(['gl:import-start']);
    expect(loaderState.setOption).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve();
      await flushMicrotasks();
    });

    expect(loaderState.events).toEqual([
      'gl:import-start',
      'gl:loaded',
      'echarts:init',
      'echarts:setOption'
    ]);
    expect(loaderState.init.mock.calls[0][1]).toBeUndefined();
    expect(loaderState.setOption).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="echarts-error-card"]')).toBeNull();
  });

  it('waits for echarts-gl when 3D options are nested under baseOption', async () => {
    const deferred = createDeferred();
    loaderState.glMode = 'deferred';
    loaderState.glDeferred = deferred;
    registerGlMock();

    const { default: FreshEChartsCodeBlock } =
      await import('@/components/Markdown/components/EChartsCodeBlock');

    await act(async () => {
      root.render(React.createElement(FreshEChartsCodeBlock, { code: TIMELINE_3D_CODE }));
      await flushMicrotasks();
    });

    expect(loaderState.setOption).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve();
      await flushMicrotasks();
    });

    expect(loaderState.events).toEqual([
      'gl:import-start',
      'gl:loaded',
      'echarts:init',
      'echarts:setOption'
    ]);
    expect(loaderState.setOption).toHaveBeenCalledTimes(1);
  });

  it('loads GL for media options without replacing the multi-series axis formatter', async () => {
    const deferred = createDeferred();
    loaderState.glMode = 'deferred';
    loaderState.glDeferred = deferred;
    registerGlMock();

    const { default: FreshEChartsCodeBlock } =
      await import('@/components/Markdown/components/EChartsCodeBlock');

    await act(async () => {
      root.render(React.createElement(FreshEChartsCodeBlock, { code: MEDIA_3D_CODE }));
      await flushMicrotasks();
    });

    expect(loaderState.events).toEqual(['gl:import-start']);
    expect(loaderState.setOption).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve();
      await flushMicrotasks();
    });

    expect(loaderState.events).toEqual([
      'gl:import-start',
      'gl:loaded',
      'echarts:init',
      'echarts:setOption'
    ]);
    expect(loaderState.setOption).toHaveBeenCalledTimes(1);
    expect(loaderState.init.mock.calls[0][1]).toBeUndefined();
    expect(loaderState.setOption.mock.calls[0][0].baseOption.tooltip).toEqual({
      trigger: 'axis',
      renderMode: 'richText'
    });
    expect(container.querySelector('[data-testid="echarts-error-card"]')).toBeNull();
  });
});
