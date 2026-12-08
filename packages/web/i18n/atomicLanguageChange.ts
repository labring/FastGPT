import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { I18nNsType } from './i18next';
import { I18N_NAMESPACES } from './constants';
import { loadLanguageBundleWithRetry } from './resourceLoaders';
import {
  getLanguageStorageKind,
  getLangMapping,
  getRequiredI18nLanguages,
  persistLanguagePreference,
  restoreLanguagePreference,
  snapshotLanguagePreference,
  type LanguageStorageKind
} from './utils';

type I18nLike = {
  language?: string;
  options?: { ns?: string | readonly string[] };
  reportNamespaces?: { getUsedNamespaces?: () => string[] };
  hasResourceBundle: (language: string, namespace: string) => boolean;
  getResourceBundle?: (language: string, namespace: string) => Record<string, unknown>;
  addResourceBundle: (
    language: string,
    namespace: string,
    resource: Record<string, unknown>,
    deep?: boolean,
    overwrite?: boolean
  ) => void;
  removeResourceBundle?: (language: string, namespace: string) => void;
  changeLanguage: (language: string) => Promise<unknown>;
  on: (event: string, callback: (...args: unknown[]) => void) => void;
  off: (event: string, callback: (...args: unknown[]) => void) => void;
};

type StagedResource = {
  language: localeType;
  namespace: I18nNsType[number];
  resource: Record<string, unknown>;
  existed: boolean;
  previousResource?: Record<string, unknown>;
};

type LanguagePreferenceSnapshot = ReturnType<typeof snapshotLanguagePreference> & {
  key: string;
};

export type AtomicLanguageChangeOptions = {
  i18n: I18nLike;
  language: string;
  storageKey: string;
};

let languageChangeQueue = Promise.resolve();
const LANGUAGE_BUNDLE_NAMESPACES = I18N_NAMESPACES as I18nNsType;

const preloadResources = async (languages: localeType[], i18n: I18nLike) => {
  const languagesToLoad = languages.filter(
    (language) =>
      !LANGUAGE_BUNDLE_NAMESPACES.every((namespace) => i18n.hasResourceBundle(language, namespace))
  );
  const bundles = await Promise.all(
    languagesToLoad.map(async (language) => ({
      language,
      bundle: await loadLanguageBundleWithRetry(language)
    }))
  );

  return bundles.flatMap(({ language, bundle }) =>
    LANGUAGE_BUNDLE_NAMESPACES.map(
      (namespace): StagedResource => ({
        language,
        namespace,
        resource: bundle[namespace],
        existed: i18n.hasResourceBundle(language, namespace),
        previousResource: i18n.getResourceBundle?.(language, namespace)
      })
    )
  );
};

const addResources = (i18n: I18nLike, resources: StagedResource[]) => {
  for (const item of resources) {
    i18n.addResourceBundle(item.language, item.namespace, item.resource, true, true);
  }
};

const removeNewResources = (i18n: I18nLike, resources: StagedResource[]) => {
  for (const item of resources) {
    if (item.existed && item.previousResource) {
      i18n.addResourceBundle(item.language, item.namespace, item.previousResource, true, true);
    } else if (!item.existed && i18n.removeResourceBundle) {
      i18n.removeResourceBundle(item.language, item.namespace);
    }
  }
};

const hasRequiredResources = (
  i18n: I18nLike,
  languages: localeType[],
  namespaces: I18nNsType[number][]
) =>
  languages.every((language) =>
    namespaces.every((namespace) => i18n.hasResourceBundle(language, namespace))
  );

const restoreLanguage = async (i18n: I18nLike, language: localeType) => {
  if (getLangMapping(i18n.language || '') === language) return;
  try {
    await i18n.changeLanguage(language);
  } catch {
    // Keep the original language-load error as the user-visible failure.
  }
};

const restorePreference = (snapshot: LanguagePreferenceSnapshot, expectedValue: localeType) => {
  try {
    restoreLanguagePreference(snapshot, { key: snapshot.key, expectedValue });
  } catch {
    // Storage rollback is best effort; memory state and i18next still roll back below.
  }
};

const runAtomicLanguageChange = async ({
  i18n,
  language: rawLanguage,
  storageKey
}: AtomicLanguageChangeOptions) => {
  const language = getLangMapping(rawLanguage);
  const requiredLanguages = getRequiredI18nLanguages(language);
  const activeNamespaces = [...LANGUAGE_BUNDLE_NAMESPACES];
  const failedLoading: unknown[] = [];
  const onFailedLoading = (failedLanguage: unknown, failedNamespace: unknown, error: unknown) => {
    if (
      typeof failedLanguage === 'string' &&
      typeof failedNamespace === 'string' &&
      requiredLanguages.includes(getLangMapping(failedLanguage)) &&
      activeNamespaces.includes(failedNamespace as I18nNsType[number])
    ) {
      failedLoading.push(error);
    }
  };
  let stagedResources: StagedResource[] = [];
  let storageSnapshot: LanguagePreferenceSnapshot | undefined;
  let previousLanguage: localeType | undefined;

  try {
    // 1. Prepare：先加载并校验完整语言链，避免在资源不完整时写入存储或切换语言。
    stagedResources = await preloadResources(requiredLanguages, i18n);
    addResources(i18n, stagedResources);
    if (!hasRequiredResources(i18n, requiredLanguages, activeNamespaces)) {
      throw new Error(`Language resources are incomplete: ${language}`);
    }

    // 2. Snapshot & persist before notify：资源预检通过后、首次写入前再捕获快照，
    // 避免异步加载失败时用过期快照覆盖其他标签页已保存的偏好；
    // 先提交权威存储再同步进入 changeLanguage，消除 languageChanged 触发同步渲染时的撕裂窗口。
    const storageKind: LanguageStorageKind = getLanguageStorageKind(storageKey);
    storageSnapshot = {
      ...snapshotLanguagePreference(storageKey, storageKind),
      key: storageKey
    };
    persistLanguagePreference({ value: language, key: storageKey, kind: storageKind });

    // 3. Switch & verify：切换 i18next 并确认无 failedLoading、当前语言与资源链完整。
    previousLanguage = getLangMapping(i18n.language || language);
    i18n.on('failedLoading', onFailedLoading);
    await i18n.changeLanguage(language);
    i18n.off('failedLoading', onFailedLoading);

    if (
      failedLoading.length > 0 ||
      getLangMapping(i18n.language || '') !== language ||
      !hasRequiredResources(i18n, requiredLanguages, activeNamespaces)
    ) {
      throw new Error(`Language resources are incomplete: ${language}`);
    }
  } catch (error) {
    i18n.off('failedLoading', onFailedLoading);
    // 回滚与提交对称：仅在实际尝试写入后再按本次写入值回滚权威存储，再回退 i18next，
    // 避免资源加载失败或跨标签页并发写入时覆写其他标签页已保存的偏好。
    if (storageSnapshot) {
      restorePreference(storageSnapshot, language);
    }
    if (previousLanguage) {
      await restoreLanguage(i18n, previousLanguage);
    }
    removeNewResources(i18n, stagedResources);
    throw error;
  }
};

/**
 * 以串行队列执行语言切换：资源、i18next 当前语言和权威存储要么一起成功，要么恢复旧状态。
 */
export const changeLanguageAtomically = (options: AtomicLanguageChangeOptions) => {
  const next = languageChangeQueue.then(() => runAtomicLanguageChange(options));
  languageChangeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
};
