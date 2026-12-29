import { describe, expect, it } from 'vitest';
import {
  formatDeprecationDate,
  getDeprecationDayStart,
  getDeprecationDaysRemaining
} from '../../../../core/ai/model/deprecation';

describe('model deprecation calendar', () => {
  it.each([
    ['2027-01-29T15:59:59.999Z', 61],
    ['2027-01-29T16:00:00.000Z', 60],
    ['2027-02-28T16:00:00.000Z', 30],
    ['2027-03-27T16:00:00.000Z', 3],
    ['2027-03-30T15:59:59.999Z', 1],
    ['2027-03-30T16:00:00.000Z', 0],
    ['2027-03-31T16:00:00.000Z', -1]
  ])('counts calendar days at %s in UTC+8', (time, expected) => {
    expect(getDeprecationDaysRemaining('2027-03-31', new Date(time))).toBe(expected);
  });

  it('shows the same leap day before and after JSON serialization', () => {
    const midnight = getDeprecationDayStart('2028-02-28T08:00:00-08:00');
    expect(midnight.toISOString()).toBe('2028-02-28T16:00:00.000Z');
    expect(formatDeprecationDate(midnight)).toBe('2028-02-29');
    expect(formatDeprecationDate(midnight.toISOString())).toBe('2028-02-29');
  });
});
