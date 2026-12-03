import { describe, expect, it } from 'vitest';
import {
  isFilterStorageKeyReady,
  resolvePersistedFilterValue
} from '../../hooks/usePersistedFilters';

const numberSchema = {
  safeParse: (data: unknown) =>
    typeof data === 'number' ? { success: true as const, data } : { success: false as const }
};

describe('usePersistedFilters helpers', () => {
  it('treats blank keys as unready and falls back on invalid storage', () => {
    expect(isFilterStorageKeyReady('')).toBe(false);
    expect(isFilterStorageKeyReady('fastgpt:filters:team')).toBe(true);
    expect(
      resolvePersistedFilterValue({ raw: undefined, schema: numberSchema, defaultValue: 3 })
    ).toBe(3);
    expect(resolvePersistedFilterValue({ raw: 'bad', schema: numberSchema, defaultValue: 3 })).toBe(
      3
    );
    expect(resolvePersistedFilterValue({ raw: 8, schema: numberSchema, defaultValue: 3 })).toBe(8);
  });
});
