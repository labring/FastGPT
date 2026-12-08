import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import {
  canUseLanguageCookie,
  canUseLanguageLocalStorage,
  getClientLanguagePreference,
  getLanguageStorageKind,
  getLangMapping,
  getPersistedLang,
  getRequiredI18nLanguages,
  getLangFromLocalStorage,
  LANG_KEY,
  persistLanguagePreference,
  readLanguagePreference,
  restoreLanguagePreference,
  snapshotLanguagePreference
} from '@fastgpt/web/i18n/utils';

const originalLocalStorage = globalThis.localStorage;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;

const createLocalStorage = () => {
  const values = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key))
  };
};

const installCookieDocument = () => {
  const values = new Map<string, string>();
  const writes: string[] = [];
  const cookieDocument = {
    writes,
    get cookie() {
      return [...values].map(([key, value]) => `${key}=${value}`).join('; ');
    },
    set cookie(value: string) {
      writes.push(value);
      const [pair, ...attributes] = value.split(';').map((item) => item.trim());
      const [key, cookieValue] = pair.split('=');
      const maxAge = attributes.find((item) => item.toLowerCase().startsWith('max-age='));
      const expires = attributes.find((item) => item.toLowerCase().startsWith('expires='));
      if (
        maxAge?.split('=')[1] === '0' ||
        (expires && Date.parse(expires.slice('expires='.length)) <= 0)
      ) {
        values.delete(key);
      } else {
        values.set(key, cookieValue);
      }
    }
  };
  vi.stubGlobal('document', cookieDocument);
  return cookieDocument;
};

const installBlockedCookieDocument = () => {
  vi.stubGlobal('document', {
    get cookie() {
      return '';
    },
    set cookie(_value: string) {
      // Simulate browser policy silently rejecting cookie writes.
    }
  });
};

beforeEach(() => {
  vi.stubGlobal('localStorage', createLocalStorage());
});

afterEach(() => {
  if (originalLocalStorage === undefined) vi.unstubAllGlobals();
  else vi.stubGlobal('localStorage', originalLocalStorage);
  if (originalDocument === undefined) vi.stubGlobal('document', undefined);
  else vi.stubGlobal('document', originalDocument);
  if (originalNavigator === undefined) vi.stubGlobal('navigator', undefined);
  else vi.stubGlobal('navigator', originalNavigator);
});

describe('getRequiredI18nLanguages', () => {
  it('returns only Simplified Chinese when it is the active language', () => {
    expect(getRequiredI18nLanguages(LangEnum.zh_CN)).toEqual([LangEnum.zh_CN]);
  });

  it.each([LangEnum.en, LangEnum.zh_Hant, LangEnum.ko_KR, LangEnum.tr_TR])(
    'appends Simplified Chinese fallback for %s',
    (language) => {
      expect(getRequiredI18nLanguages(language)).toEqual([language, LangEnum.zh_CN]);
    }
  );
});

describe('getLangMapping', () => {
  it('maps script-specific Traditional Chinese locales to zh-Hant', () => {
    expect(getLangMapping('zh-Hant-TW')).toBe(LangEnum.zh_Hant);
    expect(getLangMapping('zh-Hant-HK')).toBe(LangEnum.zh_Hant);
    expect(getLangMapping(' zh_hant_tw ')).toBe(LangEnum.zh_Hant);
  });

  it.each(['ko', 'ko-KR', 'ko-kr', 'KO_KR'])('maps Korean locale variant %s to ko-KR', (locale) => {
    expect(getLangMapping(locale)).toBe(LangEnum.ko_KR);
  });

  it.each(['tr', 'tr-TR', 'tr-tr', 'TR_TR'])(
    'maps Turkish locale variant %s to tr-TR',
    (locale) => {
      expect(getLangMapping(locale)).toBe(LangEnum.tr_TR);
    }
  );

  it('falls back to English for unsupported locale', () => {
    expect(getLangMapping('fr-FR')).toBe(LangEnum.en);
  });
});

describe('language storage capability and persistence', () => {
  it('uses localStorage when cookies are unavailable', () => {
    expect(canUseLanguageCookie()).toBe(false);
    expect(canUseLanguageLocalStorage()).toBe(true);
    expect(getLanguageStorageKind()).toBe('localStorage');

    persistLanguagePreference({ value: LangEnum.zh_CN, key: 'test-language' });
    expect(readLanguagePreference('test-language', 'localStorage')).toBe(LangEnum.zh_CN);
    expect(getLangFromLocalStorage('test-language')).toBe(LangEnum.zh_CN);
  });

  it('uses a real cookie when it can be written and read back', () => {
    const cookieDocument = installCookieDocument();
    expect(canUseLanguageCookie()).toBe(true);
    expect(getLanguageStorageKind()).toBe('cookie');

    persistLanguagePreference({ value: LangEnum.en, key: 'cookie-language', kind: 'cookie' });
    expect(readLanguagePreference('cookie-language', 'cookie')).toBe(LangEnum.en);
    expect(cookieDocument.writes.some((value: string) => /path=\//i.test(value))).toBe(true);
    expect(cookieDocument.writes.some((value: string) => /expires=/i.test(value))).toBe(true);
    expect(cookieDocument.writes.some((value: string) => /max-age=/i.test(value))).toBe(false);
  });

  it('uses Cookie as the authority when localStorage is unavailable', () => {
    installCookieDocument();
    vi.stubGlobal('localStorage', undefined);

    expect(getLanguageStorageKind('cookie-only-language')).toBe('cookie');
    persistLanguagePreference({ value: LangEnum.zh_Hant, key: 'cookie-only-language' });
    expect(readLanguagePreference('cookie-only-language', 'cookie')).toBe(LangEnum.zh_Hant);
  });

  it('falls back to localStorage when Cookie writes are blocked', () => {
    installBlockedCookieDocument();

    expect(canUseLanguageCookie()).toBe(false);
    expect(getLanguageStorageKind()).toBe('localStorage');
    persistLanguagePreference({ value: LangEnum.zh_CN, key: 'blocked-cookie-language' });
    expect(readLanguagePreference('blocked-cookie-language', 'localStorage')).toBe(LangEnum.zh_CN);
  });

  it('falls back to memory when localStorage access throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('localStorage blocked');
      },
      setItem: () => {
        throw new Error('localStorage blocked');
      },
      removeItem: () => {
        throw new Error('localStorage blocked');
      }
    });

    expect(canUseLanguageLocalStorage()).toBe(false);
    expect(getLanguageStorageKind()).toBe('memory');
    expect(getLangFromLocalStorage()).toBeUndefined();
    persistLanguagePreference({ value: LangEnum.en, key: 'throwing-local-storage' });
    expect(readLanguagePreference('throwing-local-storage', 'memory')).toBe(LangEnum.en);
  });

  it('falls back to memory when both browser stores are unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(getLanguageStorageKind()).toBe('memory');

    persistLanguagePreference({ value: LangEnum.zh_Hant, key: 'memory-language', kind: 'memory' });
    expect(readLanguagePreference('memory-language', 'memory')).toBe(LangEnum.zh_Hant);
  });

  it('captures and restores a localStorage preference snapshot', () => {
    persistLanguagePreference({
      value: LangEnum.en,
      key: 'rollback-language',
      kind: 'localStorage'
    });
    const snapshot = snapshotLanguagePreference('rollback-language');
    persistLanguagePreference({
      value: LangEnum.zh_CN,
      key: 'rollback-language',
      kind: 'localStorage'
    });

    restoreLanguagePreference(snapshot, 'rollback-language');
    expect(readLanguagePreference('rollback-language', 'localStorage')).toBe(LangEnum.en);
  });

  it('reads the request language from localStorage before memory and navigator.language', () => {
    persistLanguagePreference({ value: LangEnum.zh_Hant, key: 'request-language', kind: 'memory' });
    const storage = createLocalStorage();
    storage.getItem.mockReturnValue(LangEnum.zh_CN);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { language: 'en-US' });

    expect(getClientLanguagePreference()).toBe(LangEnum.zh_CN);
  });

  it('falls back to memory when localStorage is unavailable', () => {
    persistLanguagePreference({ value: LangEnum.zh_Hant, kind: 'memory' });
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('navigator', { language: 'en-US' });

    expect(getClientLanguagePreference()).toBe(LangEnum.zh_Hant);
  });

  it('falls back to navigator.language when browser storage is unavailable', () => {
    restoreLanguagePreference({ kind: 'memory' });
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('navigator', { language: 'zh-TW' });

    expect(getClientLanguagePreference()).toBe(LangEnum.zh_Hant);
  });

  it('keeps the localStorage mirror when the language Cookie has expired', () => {
    installCookieDocument();
    const storage = createLocalStorage();
    storage.setItem(LANG_KEY, LangEnum.zh_Hant);
    vi.stubGlobal('localStorage', storage);

    expect(getPersistedLang()).toBe(LangEnum.zh_Hant);
  });

  it('clears the localStorage mirror when rolling back an initially empty Cookie snapshot', () => {
    installCookieDocument();
    const storage = createLocalStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { language: 'en-US' });

    const key = 'cookie-empty-rollback';
    const snapshot = snapshotLanguagePreference(key, 'cookie');
    persistLanguagePreference({ value: LangEnum.zh_CN, key, kind: 'cookie' });
    expect(getPersistedLang(key)).toBe(LangEnum.zh_CN);

    restoreLanguagePreference(snapshot, key);
    expect(readLanguagePreference(key, 'cookie')).toBeUndefined();
    expect(getLangFromLocalStorage(key)).toBeUndefined();
    expect(getPersistedLang(key)).toBeUndefined();
    expect(getClientLanguagePreference(key)).toBe(LangEnum.en);
  });

  it('restores the previous localStorage mirror when rolling back an initially empty Cookie snapshot', () => {
    installCookieDocument();
    const storage = createLocalStorage();
    const key = 'cookie-empty-with-mirror-rollback';
    storage.setItem(key, LangEnum.zh_Hant);
    vi.stubGlobal('localStorage', storage);

    const snapshot = snapshotLanguagePreference(key, 'cookie');
    persistLanguagePreference({ value: LangEnum.zh_CN, key, kind: 'cookie' });
    expect(getLangFromLocalStorage(key)).toBe(LangEnum.zh_CN);

    restoreLanguagePreference(snapshot, key);
    expect(readLanguagePreference(key, 'cookie')).toBeUndefined();
    expect(getLangFromLocalStorage(key)).toBe(LangEnum.zh_Hant);
    expect(getPersistedLang(key)).toBe(LangEnum.zh_Hant);
  });

  it('restores Cookie, localStorage mirror, and memory independently when their original values differed', () => {
    const cookieDocument = installCookieDocument();
    const storage = createLocalStorage();
    const key = 'cookie-distinct-stores-rollback';
    cookieDocument.cookie = `${key}=${LangEnum.en}; path=/`;
    storage.setItem(key, LangEnum.zh_Hant);
    vi.stubGlobal('localStorage', storage);

    const snapshot = snapshotLanguagePreference(key, 'cookie');
    persistLanguagePreference({ value: LangEnum.zh_CN, key, kind: 'cookie' });
    expect(readLanguagePreference(key, 'cookie')).toBe(LangEnum.zh_CN);
    expect(getLangFromLocalStorage(key)).toBe(LangEnum.zh_CN);
    expect(readLanguagePreference(key, 'memory')).toBe(LangEnum.zh_CN);

    restoreLanguagePreference(snapshot, { key, expectedValue: LangEnum.zh_CN });
    expect(readLanguagePreference(key, 'cookie')).toBe(LangEnum.en);
    expect(getLangFromLocalStorage(key)).toBe(LangEnum.zh_Hant);
    expect(readLanguagePreference(key, 'memory')).toBeUndefined();
  });

  it('restores localStorage and memory independently when their original values differed', () => {
    const storage = createLocalStorage();
    const key = 'local-storage-distinct-memory-rollback';
    storage.setItem(key, LangEnum.en);
    vi.stubGlobal('localStorage', storage);
    persistLanguagePreference({ value: LangEnum.zh_Hant, key, kind: 'memory' });

    const snapshot = snapshotLanguagePreference(key, 'localStorage');
    persistLanguagePreference({ value: LangEnum.zh_CN, key, kind: 'localStorage' });
    expect(readLanguagePreference(key, 'localStorage')).toBe(LangEnum.zh_CN);
    expect(readLanguagePreference(key, 'memory')).toBe(LangEnum.zh_CN);

    restoreLanguagePreference(snapshot, { key, expectedValue: LangEnum.zh_CN });
    expect(readLanguagePreference(key, 'localStorage')).toBe(LangEnum.en);
    expect(readLanguagePreference(key, 'memory')).toBe(LangEnum.zh_Hant);
  });

  it('skips rolling back shared stores overwritten by another tab when expectedValue does not match', () => {
    const cookieDocument = installCookieDocument();
    const storage = createLocalStorage();
    const key = 'cross-tab-conditional-rollback';
    storage.setItem(key, LangEnum.en);
    vi.stubGlobal('localStorage', storage);

    const snapshot = snapshotLanguagePreference(key, 'cookie');
    persistLanguagePreference({ value: LangEnum.zh_CN, key, kind: 'cookie' });

    // 模拟另一个同源标签页更新了共享 Cookie 和 localStorage，但当前标签页内存仍停留在本次写入值。
    cookieDocument.cookie = `${key}=${LangEnum.ko_KR}; path=/`;
    storage.setItem(key, LangEnum.ko_KR);

    restoreLanguagePreference(snapshot, { key, expectedValue: LangEnum.zh_CN });
    expect(readLanguagePreference(key, 'cookie')).toBe(LangEnum.ko_KR);
    expect(getLangFromLocalStorage(key)).toBe(LangEnum.ko_KR);
    expect(getPersistedLang(key)).toBe(LangEnum.ko_KR);
    expect(readLanguagePreference(key, 'memory')).toBeUndefined();
  });
});
