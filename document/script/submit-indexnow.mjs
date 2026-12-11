#!/usr/bin/env node
/**
 * Zero-dependency IndexNow submission CLI for doc.fastgpt.cn (cn) and doc.fastgpt.io (io).
 * Keys live in document/lib/docs-locale.js (DOCS_INDEXNOW_KEYS) and are served at /<key>.txt
 * by document/middleware.ts only when both build variant and canonical Host match.
 *
 * Usage:
 *   node document/script/submit-indexnow.mjs --snapshot --variant <cn|io> --out <file>
 *   node document/script/submit-indexnow.mjs --diff --variant <cn|io> --before <file> --after <file> [--dry-run]
 *   node document/script/submit-indexnow.mjs --submit --variant <cn|io> --urls "https://..." [--dry-run]
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { DOCS_INDEXNOW_KEYS, getFastGPTDocsOriginForLocale } = require('../lib/docs-locale.js');

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
export const MAX_URLS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export function getDocsOriginForVariant(variant) {
  if (variant === 'cn') return getFastGPTDocsOriginForLocale('zh-CN');
  if (variant === 'io') return getFastGPTDocsOriginForLocale('en');
  throw new Error(`--variant must be one of: ${Object.keys(DOCS_INDEXNOW_KEYS).join(', ')}`);
}

export function isEligibleUrl(rawUrl, host) {
  try {
    const { protocol, hostname, search, hash } = new URL(String(rawUrl).trim());
    return protocol === 'https:' && hostname === host && !search && !hash;
  } catch {
    return false;
  }
}

export function isValidLastmod(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(trimmed)) {
    return false;
  }
  return !Number.isNaN(Date.parse(trimmed));
}

function decodeXmlText(value) {
  return value
    .trim()
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'");
}

function withCacheBuster(rawUrl, stamp) {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set('v', String(stamp));
  return parsed.href;
}

export async function fetchTextWithRetry(
  url,
  {
    fetchImpl = globalThis.fetch,
    retries = 2,
    retryDelayMs = 500,
    timeoutMs = REQUEST_TIMEOUT_MS
  } = {}
) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'cache-control': 'no-cache',
          'user-agent': 'FastGPT-Docs-IndexNow-CI/1.0'
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return await response.text();
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      const error = new Error(
        `GET ${url} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`
      );
      error.status = response.status;
      if (response.status !== 429 && response.status < 500) {
        error.nonRetryable = true;
      }
      throw error;
    } catch (error) {
      lastError = error;
      if (error.nonRetryable || attempt >= retries) break;
      await sleep(retryDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}

/**
 * Strictly parse the flat `<urlset>` XML emitted by `document/app/sitemap.xml/route.ts`.
 * Rejects HTML maintenance pages, sitemapindex documents, truncated XML, empty urlsets,
 * cross-host URLs, and malformed `<lastmod>` timestamps.
 */
export function parseSitemapXml(xml, baseUrl) {
  if (typeof xml !== 'string' || xml.trim() === '') {
    throw new Error('Sitemap XML response is empty');
  }
  if (/<sitemapindex\b/i.test(xml)) {
    throw new Error('Unexpected <sitemapindex>; docs sitemap must be a flat <urlset>');
  }
  const openMatch = xml.match(/<urlset\b[^>]*>/i);
  const closeMatch = xml.match(/<\/urlset\s*>/i);
  if (!openMatch || !closeMatch || closeMatch.index <= openMatch.index) {
    throw new Error('Invalid sitemap XML: missing complete <urlset>...</urlset> document');
  }

  const innerXml = xml.slice(openMatch.index + openMatch[0].length, closeMatch.index);
  const openUrlCount = (innerXml.match(/<url\b/gi) ?? []).length;
  const closeUrlCount = (innerXml.match(/<\/url\s*>/gi) ?? []).length;
  if (openUrlCount !== closeUrlCount) {
    throw new Error('Truncated sitemap XML: mismatched <url> tags');
  }

  const { hostname: host } = new URL(baseUrl);
  const entries = {};
  for (const match of innerXml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url\s*>/gi)) {
    const block = match[1];
    const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/i);
    if (!locMatch) {
      throw new Error('Invalid sitemap XML: <url> entry is missing <loc>');
    }
    const loc = decodeXmlText(locMatch[1]);
    if (!isEligibleUrl(loc, host)) {
      throw new Error(`Invalid or cross-host sitemap URL for ${host}: ${loc}`);
    }
    const lastmodMatch = block.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod\s*>/i);
    let lastmod = null;
    if (lastmodMatch) {
      const candidate = decodeXmlText(lastmodMatch[1]);
      if (!isValidLastmod(candidate)) {
        throw new Error(`Invalid sitemap <lastmod> for ${loc}: ${candidate}`);
      }
      lastmod = candidate;
    }
    entries[loc] = lastmod;
  }

  if (Object.keys(entries).length === 0) {
    throw new Error(`Sitemap for ${host} contains no URLs`);
  }
  return entries;
}

export function readSnapshotFile(filePath, host) {
  const resolvedPath = path.resolve(filePath);
  const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid sitemap snapshot object: ${resolvedPath}`);
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error(`Sitemap snapshot is empty: ${resolvedPath}`);
  }
  for (const [url, lastmod] of entries) {
    if (!isEligibleUrl(url, host)) {
      throw new Error(`Snapshot contains invalid or out-of-scope URL for ${host}: ${url}`);
    }
    if (lastmod !== null && !isValidLastmod(lastmod)) {
      throw new Error(`Snapshot contains invalid lastmod for ${url}: ${String(lastmod)}`);
    }
  }
  return parsed;
}

export function diffSitemaps(before, after) {
  const added = [];
  const modified = [];
  const removed = [];
  for (const [url, lastmod] of Object.entries(after)) {
    if (!Object.hasOwn(before, url)) added.push(url);
    else if (lastmod && lastmod !== before[url]) modified.push(url);
  }
  for (const url of Object.keys(before)) {
    if (!Object.hasOwn(after, url)) removed.push(url);
  }
  return { added, modified, removed };
}

export function collectUniqueUrls(urls, host, maxUrls) {
  const seen = new Set();
  const list = [];
  for (const rawUrl of urls) {
    const url = String(rawUrl || '').trim();
    if (!url || seen.has(url)) continue;
    if (!isEligibleUrl(url, host)) {
      throw new Error(`Invalid or out-of-scope URL for ${host}: ${url}`);
    }
    seen.add(url);
    list.push(url);
  }
  if (list.length > maxUrls) {
    throw new Error(
      `URL batch size ${list.length} exceeds single-request limit of ${maxUrls}; split and replay manually`
    );
  }
  return list;
}

export async function postIndexNow({
  host,
  key,
  keyLocation,
  urls,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error('postIndexNow requires at least one URL');
  }
  if (urls.length > MAX_URLS) {
    throw new Error(`IndexNow single batch limit is ${MAX_URLS}, received ${urls.length}`);
  }

  // POST is single-shot (no blind retry) to avoid duplicate notifications on ambiguous network timeouts.
  const response = await fetchImpl(INDEXNOW_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'user-agent': 'FastGPT-Docs-IndexNow-CI/1.0'
    },
    body: JSON.stringify({ host, key, keyLocation, urlList: urls }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw new Error(`IndexNow HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  return { httpStatus: response.status, submitted: urls.length };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const { fetchImpl = globalThis.fetch, retryDelayMs = 500, stamp = Date.now() } = options;
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      snapshot: { type: 'boolean' },
      diff: { type: 'boolean' },
      submit: { type: 'boolean' },
      variant: { type: 'string' },
      out: { type: 'string' },
      before: { type: 'string' },
      after: { type: 'string' },
      urls: { type: 'string' },
      'dry-run': { type: 'boolean' }
    }
  });

  const modes = ['snapshot', 'diff', 'submit'].filter((name) => values[name]);
  if (modes.length !== 1)
    throw new Error('Specify exactly one mode: --snapshot, --diff, or --submit');
  const mode = modes[0];
  const baseUrl = getDocsOriginForVariant(values.variant);
  const host = new URL(baseUrl).hostname;
  const key = DOCS_INDEXNOW_KEYS[values.variant];
  const keyLocation = `${baseUrl}/${key}.txt`;

  if (mode === 'snapshot') {
    if (!values.out) throw new Error('--snapshot requires --out <file>');
    const xml = await fetchTextWithRetry(withCacheBuster(`${baseUrl}/sitemap.xml`, stamp), {
      fetchImpl,
      retryDelayMs
    });
    const snapshot = parseSitemapXml(xml, baseUrl);
    const outPath = path.resolve(values.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    console.log(
      `[docs-indexnow] snapshot variant=${values.variant} urls=${Object.keys(snapshot).length}`
    );
    return 0;
  }

  let urls;
  if (mode === 'diff') {
    if (!values.before || !values.after) {
      throw new Error('--diff requires both --before <file> and --after <file>');
    }
    const before = readSnapshotFile(values.before, host);
    const after = readSnapshotFile(values.after, host);
    const diff = diffSitemaps(before, after);
    urls = collectUniqueUrls([...diff.added, ...diff.modified, ...diff.removed], host, MAX_URLS);
  } else {
    if (!values.urls) throw new Error('--submit requires --urls "..."');
    const rawList = values.urls.split(/[\s,]+/).filter(Boolean);
    if (rawList.length === 0) throw new Error('--urls must contain at least one URL');
    urls = collectUniqueUrls(rawList, host, MAX_URLS);
  }

  if (urls.length === 0) {
    console.log(`[docs-indexnow] variant=${values.variant} mode=${mode} status=skipped planned=0`);
    return 0;
  }

  if (values['dry-run']) {
    console.log(
      `[docs-indexnow] variant=${values.variant} mode=${mode} status=dry-run planned=${urls.length}`
    );
    for (const sample of urls.slice(0, 10)) console.log(`  - ${sample}`);
    return 0;
  }

  const confirmation = await postIndexNow({ host, key, keyLocation, urls, fetchImpl });
  console.log(
    `[docs-indexnow] variant=${values.variant} mode=${mode} status=submitted http=${confirmation.httpStatus} submitted=${confirmation.submitted}`
  );
  for (const sample of urls.slice(0, 10)) console.log(`  - ${sample}`);
  return 0;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[docs-indexnow] ${error.message}`);
      process.exitCode = 1;
    }
  );
}
