import { describe, expect, it } from 'vitest';
import { resolveAdminNumberOnBlur } from '@/pageComponents/admin/settings/AdminNumberInput';

describe('resolveAdminNumberOnBlur', () => {
  it('rounds and clamps values when precision={0}', () => {
    expect(
      resolveAdminNumberOnBlur({ draft: '2.7', fallbackValue: 1, min: 1, max: 200, precision: 0 })
    ).toBe(3);
    expect(
      resolveAdminNumberOnBlur({ draft: '1.2', fallbackValue: 1, min: 1, max: 200, precision: 0 })
    ).toBe(1);
    expect(
      resolveAdminNumberOnBlur({ draft: '0.4', fallbackValue: 1, min: 1, max: 200, precision: 0 })
    ).toBe(1);
  });

  it('preserves decimals when precision is omitted and falls back on empty/invalid input', () => {
    expect(resolveAdminNumberOnBlur({ draft: '0.5', fallbackValue: 1, min: 0.5, max: 32 })).toBe(
      0.5
    );
    expect(resolveAdminNumberOnBlur({ draft: '', fallbackValue: 1, min: 1, precision: 0 })).toBe(1);
    expect(resolveAdminNumberOnBlur({ draft: 'abc', fallbackValue: 1, min: 1, precision: 0 })).toBe(
      1
    );
  });
});
