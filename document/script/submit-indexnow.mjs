#!/usr/bin/env node
/**
 * Zero-dependency IndexNow submission CLI for doc.fastgpt.cn (cn) and doc.fastgpt.io (io).
 * Keys live in document/lib/docs-locale.js (DOCS_INDEXNOW_KEYS) and are served at /<key>.txt
 * by document/middleware.ts only when both build variant and canonical Host match.
 *
 * Usage:
 *   node document/script/submit-indexnow.mjs --snapshot --variant <cn|io> --out <file> [--keep-existing]
 *   node document/script/submit-indexnow.mjs --restore --variant <cn|io> --from-dir <dir> --out-dir <dir>
 *   node document/script/submit-indexnow.mjs --diff --variant <cn|io> --before <file> --after <file> [--release <id>] [--prev-report <file>] [--report <file>] [--force] [--dry-run]
 *   node document/script/submit-indexnow.mjs --replay --manifest <file> [--report <file>] [--force] [--dry-run]
 *   node document/script/submit-indexnow.mjs --submit --variant <cn|io> --urls "https://..." [--release <id>] [--report <file>] [--dry-run]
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
export const MAX_SITEMAP_BYTES = 4 * 1024 * 1024;
export const MAX_RECEIPT_BYTES = 16 * 1024;
export const MAX_LOCAL_JSON_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const REPORT_SCHEMA_VERSION = 1;
const VALID_ENGINE_STATUSES = new Set([
  'pending',
  'skipped',
  'dry-run',
  'submitted',
  'failed',
  'unknown'
]);

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function createSizeLimitError(label, maxBytes, detail = '') {
  const suffix = detail ? ` (${detail})` : '';
  const error = new Error(`${label} response exceeds maximum size of ${maxBytes} bytes${suffix}`);
  error.code = 'RESPONSE_TOO_LARGE';
  error.nonRetryable = true;
  return error;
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
  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2})))?$/
  );
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;

  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return false;
  }

  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
    if (match[7] !== undefined) {
      const tzHour = Number(match[8]);
      const tzMinute = Number(match[9]);
      if (tzHour > 23 || tzMinute > 59) return false;
    }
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

/**
 * Stream-read an HTTP response body up to `maxBytes` UTF-8 bytes, cancelling the underlying
 * stream immediately if the limit is exceeded so oversized remote payloads never exhaust memory.
 */
export async function readResponseTextBounded(response, maxBytes, label = 'HTTP') {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const trimmedLength = String(contentLengthHeader).trim();
    if (/^\d+$/.test(trimmedLength)) {
      const declaredBytes = Number(trimmedLength);
      if (declaredBytes > maxBytes) {
        await response.body?.cancel?.('Response exceeded content-length limit').catch(() => {});
        throw createSizeLimitError(label, maxBytes, `content-length=${declaredBytes}`);
      }
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value === undefined || value === null) continue;
        const chunk =
          value instanceof Uint8Array
            ? value
            : Buffer.from(typeof value === 'string' ? value : new Uint8Array(value));
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel('Response exceeded maximum byte limit').catch(() => {});
          completed = true;
          throw createSizeLimitError(label, maxBytes);
        }
        chunks.push(chunk);
      }
    } finally {
      if (!completed) {
        await reader.cancel('Aborted response read').catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // Reader lock may already be released after cancel.
      }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  if (typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw createSizeLimitError(label, maxBytes);
    }
    return buffer.toString('utf8');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw createSizeLimitError(label, maxBytes);
  }
  return text;
}

export async function fetchTextWithRetry(
  url,
  {
    fetchImpl = globalThis.fetch,
    retries = 2,
    retryDelayMs = 500,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxBytes = MAX_SITEMAP_BYTES,
    maxErrorBytes = MAX_RECEIPT_BYTES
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
      if (response.ok) {
        return await readResponseTextBounded(response, maxBytes, `GET ${url}`);
      }
      let errorBodyTooLarge = false;
      const detail = await readResponseTextBounded(response, maxErrorBytes, `GET ${url} error`)
        .then((text) => text.trim().slice(0, 200))
        .catch((err) => {
          if (err?.code === 'RESPONSE_TOO_LARGE') {
            errorBodyTooLarge = true;
            return `(error body exceeded ${maxErrorBytes} bytes)`;
          }
          return '';
        });
      const error = new Error(
        `GET ${url} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`
      );
      error.status = response.status;
      if (errorBodyTooLarge) {
        error.code = 'RESPONSE_TOO_LARGE';
        error.nonRetryable = true;
      } else if (response.status !== 429 && response.status < 500) {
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
 * unclosed or duplicate `<loc>` / `<lastmod>` tags, cross-host URLs, and impossible calendar dates.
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
    const openLocCount = (block.match(/<loc\b/gi) ?? []).length;
    const closeLocCount = (block.match(/<\/loc\s*>/gi) ?? []).length;
    if (openLocCount !== 1 || closeLocCount !== 1) {
      throw new Error('Invalid sitemap XML: <url> entry must contain exactly one closed <loc>');
    }
    const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/i);
    if (!locMatch) {
      throw new Error('Invalid sitemap XML: <url> entry is missing <loc>');
    }
    const loc = decodeXmlText(locMatch[1]);
    if (!isEligibleUrl(loc, host)) {
      throw new Error(`Invalid or cross-host sitemap URL for ${host}: ${loc}`);
    }

    const openLastmodCount = (block.match(/<lastmod\b/gi) ?? []).length;
    const closeLastmodCount = (block.match(/<\/lastmod\s*>/gi) ?? []).length;
    if (openLastmodCount !== closeLastmodCount || openLastmodCount > 1) {
      throw new Error(`Invalid sitemap XML: malformed or duplicate <lastmod> tag for ${loc}`);
    }

    let lastmod = null;
    if (openLastmodCount === 1) {
      const lastmodMatch = block.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod\s*>/i);
      if (!lastmodMatch) {
        throw new Error(`Invalid sitemap XML: unclosed <lastmod> tag for ${loc}`);
      }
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

function readBoundedJsonFile(filePath, maxBytes = MAX_LOCAL_JSON_BYTES) {
  const resolvedPath = path.resolve(filePath);
  const stat = fs.statSync(resolvedPath);
  if (stat.size > maxBytes) {
    throw new Error(`JSON file exceeds maximum size of ${maxBytes} bytes: ${resolvedPath}`);
  }
  return {
    resolvedPath,
    data: JSON.parse(fs.readFileSync(resolvedPath, 'utf8'))
  };
}

export function readSnapshotFile(filePath, host) {
  const { resolvedPath, data: parsed } = readBoundedJsonFile(filePath, MAX_LOCAL_JSON_BYTES);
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

export function readPushReportFile(filePath) {
  const { resolvedPath, data: parsed } = readBoundedJsonFile(filePath, MAX_LOCAL_JSON_BYTES);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid push report object: ${resolvedPath}`);
  }
  const baseUrl = getDocsOriginForVariant(parsed.variant);
  const expectedHost = new URL(baseUrl).hostname;
  if (parsed.host !== expectedHost) {
    throw new Error(
      `Push report host mismatch (${String(parsed.host)} !== ${expectedHost}): ${resolvedPath}`
    );
  }
  if (!Array.isArray(parsed.urls)) {
    throw new Error(`Push report is missing urls array: ${resolvedPath}`);
  }
  const urls = collectUniqueUrls(parsed.urls, expectedHost, MAX_URLS);
  const engineState = parsed.engines?.indexnow;
  if (
    !engineState ||
    typeof engineState !== 'object' ||
    !VALID_ENGINE_STATUSES.has(engineState.status)
  ) {
    throw new Error(`Push report has invalid engines.indexnow state: ${resolvedPath}`);
  }
  return {
    ...parsed,
    urls
  };
}

function writeJsonFile(filePath, data) {
  const outPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return outPath;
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

/**
 * Restore the earliest valid pre-deploy `before.json` and latest valid `indexnow-report.json`
 * from downloaded prior attempt artifact directories (named `*-attempt-<N>`).
 */
export function restorePriorAttemptState({ variant, fromDir, outDir }) {
  const baseUrl = getDocsOriginForVariant(variant);
  const host = new URL(baseUrl).hostname;
  const resolvedFrom = path.resolve(fromDir);
  const resolvedOut = path.resolve(outDir);

  if (!fs.existsSync(resolvedFrom) || !fs.statSync(resolvedFrom).isDirectory()) {
    return { restoredBefore: false, restoredReport: false };
  }

  const candidateDirs = fs
    .readdirSync(resolvedFrom, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const attemptMatch = entry.name.match(/-attempt-(\d+)$/);
      return {
        name: entry.name,
        fullPath: path.join(resolvedFrom, entry.name),
        attempt: attemptMatch ? Number(attemptMatch[1]) : Number.MAX_SAFE_INTEGER
      };
    })
    .sort((a, b) => a.attempt - b.attempt || a.name.localeCompare(b.name));

  // Also inspect root directory directly if artifacts were merged flat.
  const searchDirs = [...candidateDirs.map((item) => item.fullPath), resolvedFrom];

  let restoredBefore = false;
  for (const dir of searchDirs) {
    const candidate = path.join(dir, 'before.json');
    if (!fs.existsSync(candidate)) continue;
    try {
      const snapshot = readSnapshotFile(candidate, host);
      writeJsonFile(path.join(resolvedOut, 'before.json'), snapshot);
      restoredBefore = true;
      break;
    } catch {
      // Ignore corrupt prior snapshot and try the next candidate.
    }
  }

  let restoredReport = false;
  for (const dir of [...searchDirs].reverse()) {
    const candidate = path.join(dir, 'indexnow-report.json');
    if (!fs.existsSync(candidate)) continue;
    try {
      const report = readPushReportFile(candidate);
      if (report.variant !== variant) continue;
      writeJsonFile(path.join(resolvedOut, 'prev-report.json'), report);
      restoredReport = true;
      break;
    } catch {
      // Ignore corrupt prior report and try an earlier attempt.
    }
  }

  return { restoredBefore, restoredReport };
}

/**
 * Dispatch a single-shot IndexNow POST and classify errors strictly:
 * - Explicit non-2xx HTTP status -> `error.outcome = 'failed'`, `error.httpStatus = response.status`
 * - Transport drop / timeout before headers -> `error.outcome = 'unknown'`, `error.httpStatus = null`
 * - Post-2xx receipt read error or overflow -> `error.outcome = 'unknown'`, `error.httpStatus = response.status`
 */
export async function postIndexNow({
  host,
  key,
  keyLocation,
  urls,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxReceiptBytes = MAX_RECEIPT_BYTES
}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error('postIndexNow requires at least one URL');
  }
  if (urls.length > MAX_URLS) {
    throw new Error(`IndexNow single batch limit is ${MAX_URLS}, received ${urls.length}`);
  }

  // POST is single-shot (no blind retry) to avoid duplicate notifications on ambiguous network timeouts.
  let response;
  try {
    response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'user-agent': 'FastGPT-Docs-IndexNow-CI/1.0'
      },
      body: JSON.stringify({ host, key, keyLocation, urlList: urls }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (transportError) {
    const error = new Error(
      `IndexNow POST outcome unknown (transport/timeout error): ${transportError?.message || String(transportError)}`
    );
    error.outcome = 'unknown';
    error.httpStatus = null;
    error.cause = transportError;
    throw error;
  }

  if (!response.ok) {
    const detail = await readResponseTextBounded(response, maxReceiptBytes, 'IndexNow POST error')
      .then((text) => text.trim().slice(0, 200))
      .catch((err) =>
        err?.code === 'RESPONSE_TOO_LARGE'
          ? `(response body exceeded ${maxReceiptBytes} bytes)`
          : ''
      );
    const error = new Error(`IndexNow HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    error.outcome = 'failed';
    error.httpStatus = response.status;
    throw error;
  }

  // Read bounded receipt to reject abnormal oversized 2xx responses and cleanly close the stream.
  // Because 2xx headers were already received, any failure here leaves submission outcome unknown
  // while preserving the observed 2xx HTTP status.
  try {
    await readResponseTextBounded(response, maxReceiptBytes, 'IndexNow POST receipt');
  } catch (receiptError) {
    const error = new Error(
      `IndexNow HTTP ${response.status} receipt read failed (outcome unknown): ${receiptError?.message || String(receiptError)}`
    );
    error.outcome = 'unknown';
    error.httpStatus = response.status;
    if (receiptError?.code) error.code = receiptError.code;
    error.cause = receiptError;
    throw error;
  }

  return { httpStatus: response.status, submitted: urls.length };
}

function buildReport({ variant, host, release, mode, diff, urls, indexnow }) {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    variant,
    host,
    release: release || null,
    mode,
    generatedAt: new Date().toISOString(),
    diff: diff ?? null,
    urls,
    engines: {
      indexnow
    }
  };
}

function matchesReleaseReport(report, variant, release) {
  if (!report || report.variant !== variant) return false;
  if (release && report.release && report.release !== release) return false;
  return true;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    retryDelayMs = 500,
    stamp = Date.now(),
    maxSitemapBytes = MAX_SITEMAP_BYTES,
    maxReceiptBytes = MAX_RECEIPT_BYTES
  } = options;
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      snapshot: { type: 'boolean' },
      restore: { type: 'boolean' },
      diff: { type: 'boolean' },
      replay: { type: 'boolean' },
      submit: { type: 'boolean' },
      variant: { type: 'string' },
      out: { type: 'string' },
      'keep-existing': { type: 'boolean' },
      'from-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      before: { type: 'string' },
      after: { type: 'string' },
      manifest: { type: 'string' },
      'prev-report': { type: 'string' },
      report: { type: 'string' },
      release: { type: 'string' },
      urls: { type: 'string' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' }
    }
  });

  const modes = ['snapshot', 'restore', 'diff', 'replay', 'submit'].filter((name) => values[name]);
  if (modes.length !== 1) {
    throw new Error(
      'Specify exactly one mode: --snapshot, --restore, --diff, --replay, or --submit'
    );
  }
  const mode = modes[0];

  if (mode === 'restore') {
    if (!values['from-dir'] || !values['out-dir']) {
      throw new Error('--restore requires --from-dir <dir> and --out-dir <dir>');
    }
    const result = restorePriorAttemptState({
      variant: values.variant,
      fromDir: values['from-dir'],
      outDir: values['out-dir']
    });
    console.log(
      `[docs-indexnow] restore variant=${values.variant} restoredBefore=${result.restoredBefore} restoredReport=${result.restoredReport}`
    );
    return 0;
  }

  let variant = values.variant;
  let release = values.release ? values.release.trim() : null;
  let loadedManifest = null;
  if (mode === 'replay') {
    if (!values.manifest) throw new Error('--replay requires --manifest <file>');
    loadedManifest = readPushReportFile(values.manifest);
    if (variant && variant !== loadedManifest.variant) {
      throw new Error(
        `--variant ${variant} does not match manifest variant ${loadedManifest.variant}`
      );
    }
    variant = loadedManifest.variant;
    release = release ?? loadedManifest.release ?? null;
  }

  const baseUrl = getDocsOriginForVariant(variant);
  const host = new URL(baseUrl).hostname;
  const key = DOCS_INDEXNOW_KEYS[variant];
  const keyLocation = `${baseUrl}/${key}.txt`;

  if (mode === 'snapshot') {
    if (!values.out) throw new Error('--snapshot requires --out <file>');
    const outPath = path.resolve(values.out);
    if (values['keep-existing'] && fs.existsSync(outPath)) {
      const existing = readSnapshotFile(outPath, host);
      console.log(
        `[docs-indexnow] snapshot variant=${variant} status=reused urls=${Object.keys(existing).length}`
      );
      return 0;
    }
    const xml = await fetchTextWithRetry(withCacheBuster(`${baseUrl}/sitemap.xml`, stamp), {
      fetchImpl,
      retryDelayMs,
      maxBytes: maxSitemapBytes,
      maxErrorBytes: maxReceiptBytes
    });
    const snapshot = parseSitemapXml(xml, baseUrl);
    writeJsonFile(outPath, snapshot);
    console.log(
      `[docs-indexnow] snapshot variant=${variant} status=captured urls=${Object.keys(snapshot).length}`
    );
    return 0;
  }

  let prevReport = null;
  if (mode === 'diff' && values['prev-report']) {
    const prevPath = path.resolve(values['prev-report']);
    if (fs.existsSync(prevPath)) {
      prevReport = readPushReportFile(prevPath);
    }
  } else if (mode === 'replay') {
    prevReport = loadedManifest;
  }

  if (!values.force && matchesReleaseReport(prevReport, variant, release)) {
    const prevStatus = prevReport.engines?.indexnow?.status;
    if (prevStatus === 'submitted') {
      if (values.report) {
        writeJsonFile(values.report, prevReport);
      }
      console.log(
        `[docs-indexnow] variant=${variant} mode=${mode} status=already-submitted release=${prevReport.release ?? 'unknown'} submitted=${prevReport.engines.indexnow.submitted}`
      );
      return 0;
    }
    if (prevStatus === 'unknown') {
      const preservedPath = values.report
        ? writeJsonFile(values.report, prevReport)
        : values.manifest
          ? path.resolve(values.manifest)
          : path.resolve(values['prev-report']);
      const error = new Error(
        `Previous IndexNow submission for release=${prevReport.release ?? 'unknown'} has unknown outcome (http=${prevReport.engines.indexnow.httpStatus ?? 'none'}); pausing automatic retry. Inspect and replay explicitly with: node document/script/submit-indexnow.mjs --replay --manifest "${preservedPath}" --force`
      );
      error.code = 'OUTCOME_UNKNOWN_PAUSED';
      throw error;
    }
  }

  let urls;
  let diff = null;
  if (mode === 'diff') {
    if (!values.before || !values.after) {
      throw new Error('--diff requires both --before <file> and --after <file>');
    }
    const before = readSnapshotFile(values.before, host);
    const after = readSnapshotFile(values.after, host);
    diff = diffSitemaps(before, after);
    urls = collectUniqueUrls([...diff.added, ...diff.modified, ...diff.removed], host, MAX_URLS);
  } else if (mode === 'replay') {
    diff = loadedManifest.diff ?? null;
    urls = loadedManifest.urls;
  } else {
    if (!values.urls) throw new Error('--submit requires --urls "..."');
    const rawList = values.urls.split(/[\s,]+/).filter(Boolean);
    if (rawList.length === 0) throw new Error('--urls must contain at least one URL');
    urls = collectUniqueUrls(rawList, host, MAX_URLS);
  }

  const persistReport = (indexnowState) => {
    if (!values.report) return null;
    return writeJsonFile(
      values.report,
      buildReport({ variant, host, release, mode, diff, urls, indexnow: indexnowState })
    );
  };

  if (urls.length === 0) {
    persistReport({
      status: 'skipped',
      httpStatus: null,
      submitted: 0,
      error: null,
      attemptedAt: new Date().toISOString()
    });
    console.log(`[docs-indexnow] variant=${variant} mode=${mode} status=skipped planned=0`);
    return 0;
  }

  if (values['dry-run']) {
    persistReport({
      status: 'dry-run',
      httpStatus: null,
      submitted: 0,
      error: null,
      attemptedAt: new Date().toISOString()
    });
    console.log(
      `[docs-indexnow] variant=${variant} mode=${mode} status=dry-run planned=${urls.length}`
    );
    for (const sample of urls.slice(0, 10)) console.log(`  - ${sample}`);
    return 0;
  }

  // 1. Dispatch the remote POST in its own try/catch so local report persistence failures
  // never misclassify a confirmed 2xx remote submission as failed or unknown.
  const attemptedAt = new Date().toISOString();
  let confirmation = null;
  let postError = null;
  try {
    confirmation = await postIndexNow({
      host,
      key,
      keyLocation,
      urls,
      fetchImpl,
      maxReceiptBytes
    });
  } catch (error) {
    postError = error;
  }

  // 2. On confirmed remote 2xx success, persist the submitted report independently.
  if (confirmation !== null) {
    console.log(
      `[docs-indexnow] variant=${variant} mode=${mode} status=submitted http=${confirmation.httpStatus} submitted=${confirmation.submitted}`
    );
    for (const sample of urls.slice(0, 10)) console.log(`  - ${sample}`);
    try {
      persistReport({
        status: 'submitted',
        httpStatus: confirmation.httpStatus,
        submitted: confirmation.submitted,
        error: null,
        attemptedAt
      });
    } catch (reportWriteError) {
      const error = new Error(
        `IndexNow remote submission succeeded (http=${confirmation.httpStatus} submitted=${confirmation.submitted}), but failed to write local report: ${reportWriteError.message}`
      );
      error.code = 'REPORT_WRITE_FAILED';
      error.httpStatus = confirmation.httpStatus;
      error.submitted = confirmation.submitted;
      error.cause = reportWriteError;
      throw error;
    }
    return 0;
  }

  // 3. Record definite HTTP rejections as 'failed' and ambiguous transport/receipt errors as 'unknown'.
  const outcome = postError?.outcome === 'failed' ? 'failed' : 'unknown';
  const httpStatus = typeof postError?.httpStatus === 'number' ? postError.httpStatus : null;
  let savedPath = null;
  try {
    savedPath = persistReport({
      status: outcome,
      httpStatus,
      submitted: outcome === 'failed' ? 0 : null,
      error: postError.message,
      attemptedAt
    });
  } catch (reportWriteError) {
    console.error(
      `[docs-indexnow] failed to persist ${outcome} report: ${reportWriteError.message}`
    );
  }
  if (savedPath) {
    const forceFlag = outcome === 'unknown' ? ' --force' : '';
    console.error(
      `[docs-indexnow] saved ${outcome} manifest: ${savedPath} (run: node document/script/submit-indexnow.mjs --replay --manifest "${savedPath}"${forceFlag})`
    );
  }
  throw postError;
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
