import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadLanguageBundleWithRetry } = vi.hoisted(() => ({
  loadLanguageBundleWithRetry: vi.fn()
}));

vi.mock('@fastgpt/web/i18n/resourceLoaders', () => ({ loadLanguageBundleWithRetry }));

import { changeLanguageAtomically } from '@fastgpt/web/i18n/atomicLanguageChange';
import {
  getClientLanguagePreference,
  getLangFromCookie,
  getLangFromLocalStorage,
  getPersistedLang,
  readLanguagePreference
} from '@fastgpt/web/i18n/utils';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { I18N_NAMESPACES } from '@fastgpt/web/i18n/constants';

const installCookieDocument = () => {
  const values = new Map<string, string>();
  const cookieDocument = {
    get cookie() {
      return [...values].map(([key, value]) => `${key}=${value}`).join('; ');
    },
    set cookie(value: string) {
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

const createLanguageBundle = (language: string) =>
  Object.fromEntries(I18N_NAMESPACES.map((namespace) => [namespace, { language, namespace }]));

const createI18n = (language = LangEnum.en) => {
  let currentLanguage = language;
  const resources = new Map<string, Record<string, unknown>>();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const emit = (event: string, ...args: unknown[]) => {
    listeners.get(event)?.forEach((listener) => listener(...args));
  };

  return {
    get language() {
      return currentLanguage;
    },
    options: { ns: ['common'] },
    reportNamespaces: { getUsedNamespaces: () => ['common'] },
    hasResourceBundle: (lng: string, ns: string) => resources.has(`${lng}|${ns}`),
    getResourceBundle: (lng: string, ns: string) => resources.get(`${lng}|${ns}`) || {},
    addResourceBundle: (lng: string, ns: string, resource: Record<string, unknown>) => {
      resources.set(`${lng}|${ns}`, resource);
    },
    removeResourceBundle: (lng: string, ns: string) => resources.delete(`${lng}|${ns}`),
    changeLanguage: vi.fn(async (lng: string) => {
      currentLanguage = lng;
      emit('languageChanged', lng);
    }),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(event) || new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    },
    emit
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', {
    values: new Map<string, string>(),
    getItem(key: string) {
      return this.values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      this.values.set(key, value);
    },
    removeItem(key: string) {
      this.values.delete(key);
    }
  });
  vi.stubGlobal('document', undefined);
});

describe('changeLanguageAtomically', () => {
  it('preloads the language chain before switching and persists only after validation', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n();

    await changeLanguageAtomically({
      i18n,
      language: LangEnum.zh_CN,
      storageKey: 'atomic-language'
    });

    expect(loadLanguageBundleWithRetry).toHaveBeenCalledWith('zh-CN');
    expect(loadLanguageBundleWithRetry).toHaveBeenCalledTimes(1);
    expect(i18n.language).toBe(LangEnum.zh_CN);
    expect(i18n.changeLanguage).toHaveBeenCalledOnce();
    expect(localStorage.getItem('atomic-language')).toBe(LangEnum.zh_CN);
  });

  it('does not switch or persist when a required resource fails', async () => {
    const error = new Error('chunk unavailable');
    loadLanguageBundleWithRetry.mockRejectedValue(error);
    const i18n = createI18n();

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey: 'failed-language'
      })
    ).rejects.toBe(error);

    expect(i18n.language).toBe(LangEnum.en);
    expect(i18n.changeLanguage).not.toHaveBeenCalled();
    expect(localStorage.getItem('failed-language')).toBeNull();
  });

  it('复用 i18next 中已经完整注册的语言包', async () => {
    const i18n = createI18n();
    for (const namespace of I18N_NAMESPACES) {
      i18n.addResourceBundle(LangEnum.zh_CN, namespace, {
        language: LangEnum.zh_CN,
        namespace
      });
    }

    await changeLanguageAtomically({
      i18n,
      language: LangEnum.zh_CN,
      storageKey: 'cached-language'
    });

    expect(loadLanguageBundleWithRetry).not.toHaveBeenCalled();
    expect(i18n.language).toBe(LangEnum.zh_CN);
  });

  it('rolls back when changeLanguage resolves but reports failedLoading', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n();
    i18n.changeLanguage.mockImplementationOnce(async (lng: string) => {
      i18n.emit('failedLoading', lng, 'common', new Error('backend failure'));
    });

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey: 'event-failed-language'
      })
    ).rejects.toThrow('Language resources are incomplete');

    expect(i18n.language).toBe(LangEnum.en);
    expect(localStorage.getItem('event-failed-language')).toBeNull();
  });

  it('rolls back when changeLanguage resolves without applying the target language', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n();
    i18n.changeLanguage.mockImplementationOnce(async () => undefined);

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey: 'wrong-language'
      })
    ).rejects.toThrow('Language resources are incomplete');

    expect(i18n.language).toBe(LangEnum.en);
    expect(localStorage.getItem('wrong-language')).toBeNull();
  });

  it('rolls back when the selected storage cannot verify a write', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n();
    const storage = globalThis.localStorage;
    const originalSetItem = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (key !== 'write-failure-language') originalSetItem(key, value);
    };

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey: 'write-failure-language'
      })
    ).rejects.toThrow('Failed to persist language preference');

    expect(i18n.changeLanguage).not.toHaveBeenCalled();
    expect(i18n.language).toBe(LangEnum.en);
    expect(storage.getItem('write-failure-language')).toBeNull();
  });

  it('serializes concurrent changes and commits the final request', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n();

    await Promise.all([
      changeLanguageAtomically({ i18n, language: LangEnum.zh_CN, storageKey: 'queued-language' }),
      changeLanguageAtomically({ i18n, language: LangEnum.zh_Hant, storageKey: 'queued-language' })
    ]);

    expect(i18n.language).toBe(LangEnum.zh_Hant);
    expect(localStorage.getItem('queued-language')).toBe(LangEnum.zh_Hant);
  });

  it('persists the target language before emitting languageChanged so subscribers never observe torn state', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n(LangEnum.en);
    const storageKey = 'consistent-commit-language';
    localStorage.setItem(storageKey, LangEnum.en);

    const observedDuringEvent: Array<{ i18nLang: string; persistedLang: string | undefined }> = [];
    i18n.on('languageChanged', () => {
      observedDuringEvent.push({
        i18nLang: i18n.language,
        persistedLang: getClientLanguagePreference(storageKey)
      });
    });

    await changeLanguageAtomically({
      i18n,
      language: LangEnum.zh_CN,
      storageKey
    });

    expect(observedDuringEvent).toEqual([
      { i18nLang: LangEnum.zh_CN, persistedLang: LangEnum.zh_CN }
    ]);
  });

  it('restores storage before emitting rollback languageChanged when changeLanguage reports failedLoading', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n(LangEnum.en);
    const storageKey = 'consistent-rollback-language';
    localStorage.setItem(storageKey, LangEnum.en);

    const observedDuringEvent: Array<{ i18nLang: string; persistedLang: string | undefined }> = [];
    i18n.on('languageChanged', () => {
      observedDuringEvent.push({
        i18nLang: i18n.language,
        persistedLang: getClientLanguagePreference(storageKey)
      });
    });

    const originalChangeLanguage = i18n.changeLanguage.getMockImplementation()!;
    i18n.changeLanguage.mockImplementationOnce(async (lng: string) => {
      await originalChangeLanguage(lng);
      i18n.emit('failedLoading', lng, 'common', new Error('backend failure'));
    });

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey
      })
    ).rejects.toThrow('Language resources are incomplete');

    expect(observedDuringEvent).toEqual([
      { i18nLang: LangEnum.zh_CN, persistedLang: LangEnum.zh_CN },
      { i18nLang: LangEnum.en, persistedLang: LangEnum.en }
    ]);
    expect(i18n.language).toBe(LangEnum.en);
    expect(localStorage.getItem(storageKey)).toBe(LangEnum.en);
  });

  it('aborts before persisting or switching when loaded resources are missing a required namespace', async () => {
    loadLanguageBundleWithRetry.mockImplementation(async (language: string) => {
      const partialBundle = createLanguageBundle(language);
      delete partialBundle.common;
      return partialBundle;
    });
    const i18n = createI18n(LangEnum.en);
    const originalAddResourceBundle = i18n.addResourceBundle;
    i18n.addResourceBundle = (lng: string, ns: string, resource: Record<string, unknown>) => {
      if (resource) originalAddResourceBundle(lng, ns, resource);
    };

    const storageKey = 'incomplete-bundle-language';
    localStorage.setItem(storageKey, LangEnum.en);

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey
      })
    ).rejects.toThrow('Language resources are incomplete');

    expect(i18n.changeLanguage).not.toHaveBeenCalled();
    expect(i18n.language).toBe(LangEnum.en);
    expect(localStorage.getItem(storageKey)).toBe(LangEnum.en);
  });

  it('preserves another tab preference saved while resource loading fails', async () => {
    const cookieDocument = installCookieDocument();
    const storageKey = 'cross-tab-preload-fail-language';
    // 标签页 A：Cookie 已到期，仅有 localStorage=en。
    localStorage.setItem(storageKey, LangEnum.en);

    let rejectLoad!: (error: Error) => void;
    loadLanguageBundleWithRetry.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLoad = reject;
        })
    );

    const i18n = createI18n(LangEnum.en);
    const pendingChange = changeLanguageAtomically({
      i18n,
      language: LangEnum.zh_CN,
      storageKey
    });

    // 等待 preloadResources 启动后，模拟同源标签页 B 成功切换并保存 ko-KR。
    await Promise.resolve();
    cookieDocument.cookie = `${storageKey}=${LangEnum.ko_KR}; path=/`;
    localStorage.setItem(storageKey, LangEnum.ko_KR);

    rejectLoad(new Error('network error'));
    await expect(pendingChange).rejects.toThrow('network error');

    expect(i18n.changeLanguage).not.toHaveBeenCalled();
    expect(i18n.language).toBe(LangEnum.en);
    expect(getLangFromCookie(storageKey)).toBe(LangEnum.ko_KR);
    expect(getLangFromLocalStorage(storageKey)).toBe(LangEnum.ko_KR);
    expect(getPersistedLang(storageKey)).toBe(LangEnum.ko_KR);
    expect(getClientLanguagePreference(storageKey)).toBe(LangEnum.ko_KR);
  });

  it('preserves another tab preference and cleans up staged resources when pre-check fails', async () => {
    const cookieDocument = installCookieDocument();
    const storageKey = 'cross-tab-precheck-fail-language';
    localStorage.setItem(storageKey, LangEnum.en);

    let resolveLoad!: (bundle: Record<string, Record<string, unknown>>) => void;
    loadLanguageBundleWithRetry.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        })
    );

    const i18n = createI18n(LangEnum.en);
    const originalAddResourceBundle = i18n.addResourceBundle;
    i18n.addResourceBundle = (lng: string, ns: string, resource: Record<string, unknown>) => {
      if (resource) originalAddResourceBundle(lng, ns, resource);
    };

    const pendingChange = changeLanguageAtomically({
      i18n,
      language: LangEnum.zh_CN,
      storageKey
    });

    await Promise.resolve();
    cookieDocument.cookie = `${storageKey}=${LangEnum.ko_KR}; path=/`;
    localStorage.setItem(storageKey, LangEnum.ko_KR);

    const partialBundle = createLanguageBundle(LangEnum.zh_CN);
    delete partialBundle.common;
    resolveLoad(partialBundle);

    await expect(pendingChange).rejects.toThrow('Language resources are incomplete');

    expect(i18n.changeLanguage).not.toHaveBeenCalled();
    expect(i18n.hasResourceBundle(LangEnum.zh_CN, 'app')).toBe(false);
    expect(getLangFromCookie(storageKey)).toBe(LangEnum.ko_KR);
    expect(getLangFromLocalStorage(storageKey)).toBe(LangEnum.ko_KR);
    expect(getPersistedLang(storageKey)).toBe(LangEnum.ko_KR);
  });

  it('does not overwrite another tab preference when rollback happens after persisting', async () => {
    const cookieDocument = installCookieDocument();
    const storageKey = 'cross-tab-post-persist-fail-language';
    cookieDocument.cookie = `${storageKey}=${LangEnum.en}; path=/`;
    localStorage.setItem(storageKey, LangEnum.en);

    loadLanguageBundleWithRetry.mockImplementation(async (language: string) =>
      createLanguageBundle(language)
    );
    const i18n = createI18n(LangEnum.en);
    const originalChangeLanguage = i18n.changeLanguage.getMockImplementation()!;
    i18n.changeLanguage.mockImplementationOnce(async (lng: string) => {
      await originalChangeLanguage(lng);
      // 模拟 changeLanguage 期间同源标签页 B 保存了 ko-KR，随后当前标签页切换失败。
      cookieDocument.cookie = `${storageKey}=${LangEnum.ko_KR}; path=/`;
      localStorage.setItem(storageKey, LangEnum.ko_KR);
      i18n.emit('failedLoading', lng, 'common', new Error('backend failure'));
    });

    await expect(
      changeLanguageAtomically({
        i18n,
        language: LangEnum.zh_CN,
        storageKey
      })
    ).rejects.toThrow('Language resources are incomplete');

    expect(i18n.language).toBe(LangEnum.en);
    expect(i18n.hasResourceBundle(LangEnum.zh_CN, 'common')).toBe(false);
    expect(getLangFromCookie(storageKey)).toBe(LangEnum.ko_KR);
    expect(getLangFromLocalStorage(storageKey)).toBe(LangEnum.ko_KR);
    expect(getPersistedLang(storageKey)).toBe(LangEnum.ko_KR);
    expect(readLanguagePreference(storageKey, 'memory')).toBeUndefined();
  });
});
