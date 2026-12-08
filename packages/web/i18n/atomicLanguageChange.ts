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

const restorePreference = (snapshot: LanguagePreferenceSnapshot) => {
  try {
    restoreLanguagePreference(snapshot, snapshot.key);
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
  const previousLanguage = getLangMapping(i18n.language || language);
  const requiredLanguages = getRequiredI18nLanguages(language);
  const activeNamespaces = [...LANGUAGE_BUNDLE_NAMESPACES];
  const storageKind: LanguageStorageKind = getLanguageStorageKind(storageKey);
  const storageSnapshot: LanguagePreferenceSnapshot = {
    ...snapshotLanguagePreference(storageKey, storageKind),
    key: storageKey,
    kind: storageKind
  };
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

  try {
    // 1. Prepare：先加载并校验完整语言链，避免在资源不完整时写入存储或切换语言。
    stagedResources = await preloadResources(requiredLanguages, i18n);
    addResources(i18n, stagedResources);
    if (!hasRequiredResources(i18n, requiredLanguages, activeNamespaces)) {
      throw new Error(`Language resources are incomplete: ${language}`);
    }

    // 2. Persist before notify：先提交权威存储，紧接着同步进入 changeLanguage；
    // 否则在 languageChanged 触发的同步渲染（如浏览器 click 微任务抢占 SyncLane）期间，
    // ClientI18nGate 与 Layout 会读到旧存储值并反向入队切回旧语言，形成无限微任务乒乓。
    persistLanguagePreference({ value: language, key: storageKey, kind: storageKind });

    // 3. Switch & verify：切换 i18next 并确认无 failedLoading、当前语言与资源链完整。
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
    // 回滚与提交对称：先恢复权威存储，再回退 i18next，避免回滚事件触发订阅方读到新存储值而反向切换。
    restorePreference(storageSnapshot);
    await restoreLanguage(i18n, previousLanguage);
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
