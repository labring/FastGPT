// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FILTER_STORAGE_KEY,
  readFilterSelection,
  writeFilterSelection
} from '../../../../components/common/TagFilter/storage';

let storage: Pick<Storage, 'clear' | 'getItem' | 'removeItem' | 'setItem'>;

beforeEach(() => {
  // Node 26 内置的 experimental localStorage getter 会阻止 Vitest jsdom 注入 window.localStorage。
  const store = new Map<string, string>();
  storage = {
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    }
  };
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('readFilterSelection', () => {
  it('returns only owned keys and tolerates missing, invalid and unavailable storage', () => {
    expect(readFilterSelection('missing')).toBeUndefined();
    expect(readFilterSelection('toString')).toBeUndefined();
    for (const value of ['null', '[]', '1', 'broken']) {
      storage.setItem(FILTER_STORAGE_KEY, value);
      expect(readFilterSelection('range')).toBeUndefined();
    }
    vi.spyOn(storage, 'getItem').mockImplementation(() => {
      throw new Error('Storage disabled');
    });
    expect(readFilterSelection('range')).toBeUndefined();
  });
});

describe('writeFilterSelection', () => {
  it('merges independent selections in one object and preserves primitive types', () => {
    writeFilterSelection('range', 90);
    writeFilterSelection('granularity', 'month');
    writeFilterSelection('enabled', false);
    writeFilterSelection('empty', '');
    expect(JSON.parse(storage.getItem(FILTER_STORAGE_KEY)!)).toEqual({
      range: 90,
      granularity: 'month',
      enabled: false,
      empty: ''
    });
    expect(readFilterSelection('range')).toBe(90);
    expect(readFilterSelection('enabled')).toBe(false);
    writeFilterSelection('range', undefined);
    expect(readFilterSelection('range')).toBeUndefined();
    expect(readFilterSelection('granularity')).toBe('month');
  });

  it('recovers malformed data and ignores write failures', () => {
    storage.setItem(FILTER_STORAGE_KEY, '{');
    writeFilterSelection('range', 30);
    expect(readFilterSelection('range')).toBe(30);
    vi.spyOn(storage, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded');
    });
    expect(() => writeFilterSelection('range', 90)).not.toThrow();
    expect(readFilterSelection('range')).toBe(30);
  });
});
