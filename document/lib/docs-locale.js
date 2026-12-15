/**
 * Supported build and runtime site variants for the documentation app.
 * @typedef {'cn' | 'io' | 'preview'} DocsSiteVariant
 */

const LOCAL_HOME_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * Isolated public IndexNow verification keys for canonical documentation hosts.
 * Disabled on preview builds and distinct from fastgpt.cn / fastgpt.io main-site keys.
 */
const DOCS_INDEXNOW_KEYS = Object.freeze({
  cn: 'a8e3d94c7b124f6095c1e8b32d4a7f19',
  io: '6c4b91f2e08a4d37b512c9f7e3a81d64'
});

/**
 * Check whether the configured home origin points to a local development host.
 * Local hosts should stay in multi-locale preview mode unless DOCS_SITE_VARIANT is explicitly set.
 * @param {string} homeOrigin
 * @returns {boolean}
 */
function isLocalHomeOrigin(homeOrigin) {
  try {
    const hostname = new URL(homeOrigin).hostname.toLowerCase();
    return LOCAL_HOME_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Resolve the docs locale from the build host used by the documentation image.
 * @param {string} homeOrigin
 * @returns {'zh-CN' | 'en'}
 */
function getFastGPTDocsLocaleFromHomeOrigin(homeOrigin) {
  return new URL(homeOrigin).hostname.endsWith('.cn') ? 'zh-CN' : 'en';
}

/**
 * Resolve the production documentation origin that owns a locale.
 * @param {'zh-CN' | 'en'} locale
 * @returns {string}
 */
function getFastGPTDocsOriginForLocale(locale) {
  const origin = {
    'zh-CN': 'https://doc.fastgpt.cn',
    en: 'https://doc.fastgpt.io'
  }[locale];

  if (origin === undefined) {
    throw new Error(`Unsupported FastGPT docs locale: ${locale}`);
  }
  return origin;
}

/**
 * Resolve the active documentation site variant from explicit build env or home domain.
 * Defaults to `'preview'` when neither variant nor home domain is configured.
 * @param {{ siteVariant?: string; homeOrigin?: string }} [options]
 * @returns {DocsSiteVariant}
 */
function resolveDocsSiteVariant(options = {}) {
  const rawVariant = (
    options.siteVariant ??
    process.env.NEXT_PUBLIC_DOCS_SITE_VARIANT ??
    process.env.DOCS_SITE_VARIANT ??
    ''
  ).trim();

  if (rawVariant !== '') {
    if (rawVariant === 'cn' || rawVariant === 'io' || rawVariant === 'preview') {
      return rawVariant;
    }
    throw new Error(`Unsupported FastGPT docs site variant: ${rawVariant}`);
  }

  const rawHomeOrigin = (
    options.homeOrigin ??
    process.env.NEXT_PUBLIC_FASTGPT_HOME_DOMAIN ??
    process.env.FASTGPT_HOME_DOMAIN ??
    ''
  ).trim();

  if (rawHomeOrigin !== '') {
    if (isLocalHomeOrigin(rawHomeOrigin)) {
      return 'preview';
    }
    return getFastGPTDocsLocaleFromHomeOrigin(rawHomeOrigin) === 'zh-CN' ? 'cn' : 'io';
  }

  return 'preview';
}

/**
 * Strip a leading `/zh-CN` or `/en` locale segment while preserving query strings and hashes.
 * @param {string} rawPath
 * @returns {{ locale: 'zh-CN' | 'en' | undefined; pathname: string; path: string }}
 */
function stripDocsLocalePrefix(rawPath) {
  const match = String(rawPath ?? '/').match(/^([^?#]*)(.*)$/);
  const pathname = match !== null && match[1] !== '' ? match[1] : '/';
  const suffix = match !== null ? match[2] : '';
  const localeMatch = pathname.match(/^\/(zh-CN|en)(?=\/|$)(.*)$/);

  if (localeMatch !== null) {
    const rest = localeMatch[2] !== '' ? localeMatch[2] : '/';
    return {
      locale: /** @type {'zh-CN' | 'en'} */ (localeMatch[1]),
      pathname: rest,
      path: `${rest}${suffix}`
    };
  }

  const normalizedPathname = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return {
    locale: undefined,
    pathname: normalizedPathname,
    path: `${normalizedPathname}${suffix}`
  };
}

/**
 * Build the unprefixed canonical production documentation URL for a locale and path.
 * @param {'zh-CN' | 'en'} locale
 * @param {string} rawPath
 * @returns {string}
 */
function getProductionDocsUrl(locale, rawPath) {
  const origin = getFastGPTDocsOriginForLocale(locale);
  const { path } = stripDocsLocalePrefix(rawPath);
  return `${origin}${path}`;
}

/**
 * Attach the current unprefixed documentation pathname as `source_page_path` on a
 * main-site `/contact` or `/contact/embed` URL unless already explicitly provided.
 * @param {string} rawUrl
 * @param {string} currentPathname
 * @returns {string}
 */
function appendSourcePagePathToContactUrl(rawUrl, currentPathname) {
  const trimmedUrl = String(rawUrl ?? '').trim();
  const trimmedPath = String(currentPathname ?? '').trim();
  if (trimmedUrl === '' || trimmedPath === '') {
    return trimmedUrl;
  }

  let parsed;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return trimmedUrl;
  }

  if (parsed.searchParams.has('source_page_path')) {
    return parsed.toString();
  }

  const normalizedPath = stripDocsLocalePrefix(trimmedPath).pathname.trim();
  if (normalizedPath.startsWith('//')) {
    return parsed.toString();
  }

  parsed.searchParams.set('source_page_path', normalizedPath.slice(0, 2048));
  return parsed.toString();
}

module.exports = {
  DOCS_INDEXNOW_KEYS,
  appendSourcePagePathToContactUrl,
  getFastGPTDocsLocaleFromHomeOrigin,
  getFastGPTDocsOriginForLocale,
  getProductionDocsUrl,
  resolveDocsSiteVariant,
  stripDocsLocalePrefix
};
