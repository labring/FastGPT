import { describe, expect, it } from 'vitest';
import { formatLatencyMs } from '@/pageComponents/admin/ops/performance/utils';

const fmt = (value: number, unit: 'ms' | 's') => `${value.toLocaleString()} ${unit}`;

describe('ops performance utils', () => {
  it.each([
    [Number.NaN, '-'],
    [Number.POSITIVE_INFINITY, '-'],
    [-1, '-'],
    [-0, fmt(0, 'ms')],
    [0, fmt(0, 'ms')],
    [0.4, fmt(0, 'ms')],
    [39, fmt(39, 'ms')],
    [999.4, fmt(999, 'ms')],
    [999.6, fmt(1, 's')],
    [1000, fmt(1, 's')],
    [1005, fmt(1.01, 's')],
    [1200, fmt(1.2, 's')],
    [1764, fmt(1.76, 's')],
    [1999, fmt(2, 's')],
    [4000, fmt(4, 's')],
    [4528, fmt(4.53, 's')],
    [22232, fmt(22.23, 's')],
    [28446, fmt(28.45, 's')],
    [1_000_000, fmt(1_000, 's')],
    [1_234_567, fmt(1_234.57, 's')]
  ])('formatLatencyMs(%s) => %s', (input, expected) => {
    expect(formatLatencyMs(input)).toBe(expected);
  });
});
