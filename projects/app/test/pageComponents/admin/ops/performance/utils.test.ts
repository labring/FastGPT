import { describe, expect, it } from 'vitest';
import { formatLatencyMs } from '@/pageComponents/admin/ops/performance/utils';

describe('ops performance utils', () => {
  it.each([
    [Number.NaN, '-'],
    [Number.POSITIVE_INFINITY, '-'],
    [-1, '-'],
    [-0, '0 ms'],
    [0, '0 ms'],
    [0.4, '0 ms'],
    [39, '39 ms'],
    [999.4, '999 ms'],
    [999.6, '1 s'],
    [1000, '1 s'],
    [1005, '1.01 s'],
    [1200, '1.2 s'],
    [1764, '1.76 s'],
    [1999, '2 s'],
    [4000, '4 s'],
    [4528, '4.53 s'],
    [22232, '22.23 s'],
    [28446, '28.45 s'],
    [1_000_000, '1,000 s'],
    [1_234_567, '1,234.57 s']
  ])('formatLatencyMs(%s) => %s', (input, expected) => {
    expect(formatLatencyMs(input)).toBe(expected);
  });
});
