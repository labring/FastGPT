import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { I18nNsType } from './i18next';
import { I18N_NAMESPACES } from './constants';
import { loadLanguageBundleWithRetry } from './resourceLoaders';
import { getLangMapping, getRequiredI18nLanguages, persistLanguagePreference } from './utils';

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
  let previousLanguage: localeType | undefined;

  try {
    // 1. Prepare：先加载并校验完整语言链，避免在资源不完整时写入存储或切换语言。
    stagedResources = await preloadResources(requiredLanguages, i18n);
    addResources(i18n, stagedResources);
    if (!hasRequiredResources(i18n, requiredLanguages, activeNamespaces)) {
      throw new Error(`Language resources are incomplete: ${language}`);
    }

    // 2. Persist before notify：预检通过后写入偏好，再同步进入 changeLanguage，
    // 消除 languageChanged 触发同步渲染时的存储/内存撕裂窗口；
    // 此时资源已就绪，不考虑后续切换失败时的存储回滚。
    persistLanguagePreference({ value: language, key: storageKey });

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
    // 加载/预检失败时尚未写入存储；预检通过后写入偏好，不考虑后续切换失败时的存储回滚，
    // 仅回退已进入切换的 i18next 语言并清理本次暂存资源。
    if (previousLanguage) {
      await restoreLanguage(i18n, previousLanguage);
    }
    removeNewResources(i18n, stagedResources);
    throw error;
  }
};

/**
 * 以串行队列执行语言切换：资源加载并预检通过后先写入语言偏好，再切换 i18next 当前语言；
 * 不考虑写入偏好后切换失败时的存储回滚，失败时回退 i18next 语言并清理本次暂存资源。
 */
export const changeLanguageAtomically = (options: AtomicLanguageChangeOptions) => {
  const next = languageChangeQueue.then(() => runAtomicLanguageChange(options));
  languageChangeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
};
