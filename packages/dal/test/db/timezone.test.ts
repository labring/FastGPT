import { describe, expect, it } from 'vitest';
import { DbConfigurationError } from '../../db/errors';
import { buildDbTimezoneChunks, parseDbTimezoneSpec } from '../../db/timezone';

describe('buildDbTimezoneChunks year bounds and date validation', () => {
  const fixedSpec = parseDbTimezoneSpec('+08:00');
  const ianaSpec = parseDbTimezoneSpec('America/New_York');

  it('rejects invalid startTime and now before branching on fixed or IANA timezone specs', () => {
    const validDate = new Date('2026-01-01T00:00:00.000Z');
    const invalidDate = new Date('invalid');

    for (const spec of [fixedSpec, ianaSpec]) {
      expect(() =>
        Array.from(
          buildDbTimezoneChunks({
            timezoneSpec: spec,
            startTime: invalidDate,
            activeYears: [2026],
            now: validDate
          })
        )
      ).toThrow(DbConfigurationError);

      expect(() =>
        Array.from(
          buildDbTimezoneChunks({
            timezoneSpec: spec,
            startTime: validDate,
            activeYears: [2026],
            now: invalidDate
          })
        )
      ).toThrow(DbConfigurationError);
    }
  });

  it('yields a single unbounded chunk for fixed offsets with valid dates', () => {
    const startTime = new Date('2026-01-01T00:00:00.000Z');
    const chunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: fixedSpec,
        startTime,
        activeYears: [1, 99, 2026],
        now: new Date('2026-06-01T00:00:00.000Z')
      })
    );

    expect(chunks).toEqual([
      {
        lowerBound: startTime,
        upperBound: null,
        schedule: {
          initialOffsetSeconds: 8 * 3600,
          transitions: []
        }
      }
    ]);
  });

  it('filters years outside OceanBase DATETIME(3) range [1000, 9999] including 1..99', () => {
    const startTime = new Date('1000-01-01T00:00:00.000Z');
    const now = new Date('2026-06-01T00:00:00.000Z');

    const excludedChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: ianaSpec,
        startTime,
        activeYears: [-1, 0, 1, 26, 99, 999, 10000],
        now
      })
    );
    expect(excludedChunks).toEqual([]);

    const mixedChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: ianaSpec,
        startTime: new Date('2024-01-01T00:00:00.000Z'),
        activeYears: [1, 99, 999, 2024, 10000],
        now: new Date('2024-06-01T00:00:00.000Z')
      })
    );
    expect(mixedChunks).toHaveLength(1);
    expect(mixedChunks[0]?.lowerBound.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(mixedChunks[0]?.upperBound).toBeNull();
  });

  it('handles [1000, 9999] boundary years and splits 1000..1025 without Date.UTC 1900-offset mapping', () => {
    const startTime = new Date('1000-01-01T00:00:00.000Z');
    const now = new Date('1000-06-01T00:00:00.000Z');

    const firstTwentySix = Array.from({ length: 26 }, (_, idx) => 1000 + idx);
    const splitChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: ianaSpec,
        startTime,
        activeYears: firstTwentySix,
        now
      })
    );
    expect(splitChunks).toHaveLength(2);
    expect(splitChunks[0]?.lowerBound.toISOString()).toBe('1000-01-01T00:00:00.000Z');
    expect(splitChunks[0]?.upperBound?.getUTCFullYear()).toBe(1025);
    expect(splitChunks[1]?.lowerBound.toISOString()).toBe(
      splitChunks[0]?.upperBound?.toISOString()
    );
    expect(splitChunks[1]?.upperBound).toBeNull();

    const extremePairChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: ianaSpec,
        startTime,
        activeYears: [1000, 9999],
        now: new Date('9999-06-01T00:00:00.000Z')
      })
    );
    expect(extremePairChunks).toHaveLength(1);
    expect(extremePairChunks[0]?.lowerBound.toISOString()).toBe('1000-01-01T00:00:00.000Z');
    expect(extremePairChunks[0]?.upperBound).toBeNull();
  });
});
