// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getNiceTickValues } from 'recharts-scale';
import {
  computeYAxisWidth,
  createLatencyYAxisFormatter
} from '../../../../components/common/charts/yAxisWidth';

const reactGlobals = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
reactGlobals.IS_REACT_ACT_ENVIRONMENT = true;

const capturedYAxisProps: Array<{ width?: number; tickFormatter?: (value: number) => string }> = [];

vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Flex: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  HStack: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  useTheme: () => ({
    colors: {
      myGray: { '500': '#667085' },
      primary: { '400': '#3B82F6' }
    }
  })
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: React.PropsWithChildren) =>
    React.createElement('div', null, children),
  LineChart: ({ children }: React.PropsWithChildren) => React.createElement('svg', null, children),
  XAxis: () => null,
  YAxis: (props: { width?: number; tickFormatter?: (value: number) => string }) => {
    capturedYAxisProps.push(props);
    return null;
  },
  CartesianGrid: () => null,
  Tooltip: () => null,
  Line: () => null,
  ReferenceLine: () => null
}));

vi.mock('../../../../components/common/MyTooltip/QuestionTip', () => ({
  default: () => null
}));

import LineChartComponent from '../../../../components/common/charts/LineChartComponent';

describe('computeYAxisWidth', () => {
  it('expands width for Recharts nice upper tick when data peaks near 10,000ms', () => {
    const rawMsWidth = computeYAxisWidth({
      data: [{ p50Ms: 120, p95Ms: 4800, p99Ms: 9600 }],
      dataKeys: ['p50Ms', 'p95Ms', 'p99Ms'],
      formatter: (v) => `${v}ms`,
      minWidth: 58
    });
    const localeMsWidth = computeYAxisWidth({
      data: [{ p50Ms: 120, p95Ms: 4800, p99Ms: 9600 }],
      dataKeys: ['p50Ms', 'p95Ms', 'p99Ms'],
      formatter: (v) => `${v.toLocaleString()}ms`
    });

    // 9600 向上取 nice 顶刻度 10000，原固定 58px 会截断首位 1，自适应宽度必须足以容纳完整标签
    expect(rawMsWidth).toBeGreaterThanOrEqual(75);
    expect(localeMsWidth).toBeGreaterThanOrEqual(80);
  });

  it('scales monotonically for larger latencies and preserves default/explicit floor widths', () => {
    const smallWidth = computeYAxisWidth({
      data: [{ count: 120 }],
      dataKeys: ['count'],
      formatter: (v) => (v >= 1000 ? `${v / 1000}K` : String(v))
    });
    const explicitFloorWidth = computeYAxisWidth({
      data: [{ count: 120 }],
      dataKeys: ['count'],
      formatter: String,
      minWidth: 96
    });
    const tenSecWidth = computeYAxisWidth({
      data: [{ p99Ms: 9600 }],
      dataKeys: ['p99Ms'],
      formatter: (v) => `${v.toLocaleString()}ms`
    });
    const hundredSecWidth = computeYAxisWidth({
      data: [{ p99Ms: 120000 }],
      dataKeys: ['p99Ms'],
      formatter: (v) => `${v.toLocaleString()}ms`
    });

    expect(smallWidth).toBe(60);
    expect(explicitFloorWidth).toBe(96);
    expect(hundredSecWidth).toBeGreaterThan(tenSecWidth);
  });

  it('handles empty, non-finite, negative, decimal-disabled and wide CJK labels safely', () => {
    expect(
      computeYAxisWidth({
        data: [],
        dataKeys: ['value'],
        formatter: (v) => `${v}ms`
      })
    ).toBe(60);

    expect(
      computeYAxisWidth({
        data: [{ value: Number.NaN }, { value: undefined }, { value: 'invalid' }],
        dataKeys: ['value'],
        formatter: (v) => `${v}ms`
      })
    ).toBe(60);

    const negativeWidth = computeYAxisWidth({
      data: [{ delta: -8700 }, { delta: 29000 }],
      dataKeys: ['delta'],
      formatter: (v) => `${v}ms`,
      allowDecimals: false
    });
    const positiveOnlyWidth = computeYAxisWidth({
      data: [{ delta: 0 }, { delta: 29000 }],
      dataKeys: ['delta'],
      formatter: (v) => `${v}ms`,
      allowDecimals: false
    });
    expect(negativeWidth).toBeGreaterThan(positiveOnlyWidth);

    const cjkWidth = computeYAxisWidth({
      data: [{ value: 10000 }],
      dataKeys: ['value'],
      formatter: (v) => `${v}毫秒`
    });
    expect(cjkWidth).toBeGreaterThanOrEqual(80);
  });

  it('evaluates the exact ticks produced by recharts-scale including negative integer domains', () => {
    const seenNegativeIntTicks: number[] = [];
    computeYAxisWidth({
      data: [{ delta: -1 }, { delta: 0 }],
      dataKeys: ['delta'],
      allowDecimals: false,
      formatter: (v) => {
        seenNegativeIntTicks.push(v);
        return String(v);
      }
    });
    expect(seenNegativeIntTicks).toEqual(getNiceTickValues([-1, 0], 5, false));
    expect(seenNegativeIntTicks).toEqual([-4, -3, -2, -1, 0]);

    const seenLatencyTicks: number[] = [];
    computeYAxisWidth({
      data: [{ p99Ms: 9600 }],
      dataKeys: ['p99Ms'],
      allowDecimals: true,
      formatter: (v) => {
        seenLatencyTicks.push(v);
        return `${v}ms`;
      }
    });
    expect(seenLatencyTicks).toEqual(getNiceTickValues([0, 9600], 5, true));
    expect(seenLatencyTicks).toEqual([0, 2500, 5000, 7500, 10000]);
  });
});

describe('createLatencyYAxisFormatter', () => {
  it('switches all ticks to seconds when every non-zero Y-axis tick is at least 1000ms', () => {
    const formatter12s = createLatencyYAxisFormatter({
      data: [{ p50Ms: 200, p99Ms: 10500 }],
      dataKeys: ['p50Ms', 'p99Ms']
    });
    expect([0, 3000, 6000, 9000, 12000].map(formatter12s)).toEqual(['0s', '3s', '6s', '9s', '12s']);

    const formatter6s = createLatencyYAxisFormatter({
      data: [{ p99Ms: 6000 }],
      dataKeys: ['p99Ms']
    });
    expect([0, 1500, 3000, 4500, 6000].map(formatter6s)).toEqual([
      '0s',
      '1.5s',
      '3s',
      '4.5s',
      '6s'
    ]);

    const formatter4s = createLatencyYAxisFormatter({
      data: [{ p99Ms: 4000 }],
      dataKeys: ['p99Ms']
    });
    expect([0, 1000, 2000, 3000, 4000].map(formatter4s)).toEqual(['0s', '1s', '2s', '3s', '4s']);
  });

  it('keeps milliseconds when any non-zero tick is below 1000ms or data is empty', () => {
    const formatter3800 = createLatencyYAxisFormatter({
      data: [{ p99Ms: 3800 }],
      dataKeys: ['p99Ms']
    });
    expect([0, 950, 1900, 2850, 3800].map(formatter3800)).toEqual([
      '0ms',
      '950ms',
      '1,900ms',
      '2,850ms',
      '3,800ms'
    ]);

    const emptyFormatter = createLatencyYAxisFormatter({
      data: [],
      dataKeys: ['p99Ms']
    });
    expect([0, 1, 2].map(emptyFormatter)).toEqual(['0ms', '1ms', '2ms']);
  });
});

describe('LineChartComponent YAxis width', () => {
  afterEach(() => {
    capturedYAxisProps.length = 0;
    document.body.replaceChildren();
  });

  it('passes an expanded YAxis width to Recharts even when caller passes a narrow yAxisWidth', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(LineChartComponent, {
          title: '检索总耗时（ms）',
          data: [
            { x: '11-28 21:00', p50Ms: 180, p95Ms: 4800, p99Ms: 9600 },
            { x: '11-29 20:00', p50Ms: 210, p95Ms: 3000, p99Ms: 8000 }
          ],
          lines: [
            { dataKey: 'p50Ms', name: 'P50', color: '#3B82F6' },
            { dataKey: 'p95Ms', name: 'P95', color: '#F59E0B' },
            { dataKey: 'p99Ms', name: 'P99', color: '#EF4444' }
          ],
          yAxisFormatter: (v: number) => `${v.toLocaleString()}ms`,
          yAxisWidth: 58
        })
      );
    });

    expect(capturedYAxisProps).toHaveLength(1);
    expect(capturedYAxisProps[0]?.width).toBeGreaterThanOrEqual(80);

    await act(async () => {
      root.unmount();
    });
  });
});
