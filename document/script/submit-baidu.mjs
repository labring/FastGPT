#!/usr/bin/env node
/**
 * Zero-dependency Baidu ordinary indexing (普通收录) push CLI for doc.fastgpt.cn (CN only).
 * Submits every added or modified URL without silent truncation; fails explicitly if the
 * batch exceeds Baidu's single-request capacity (2,000) or if Baidu does not confirm full acceptance.
 *
 * Usage:
 *   BAIDU_PUSH_TOKEN=... node document/script/submit-baidu.mjs --diff --before <file> --after <file> [--dry-run]
 *   BAIDU_PUSH_TOKEN=... node document/script/submit-baidu.mjs --submit --urls "https://doc.fastgpt.cn/..." [--dry-run]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  collectUniqueUrls,
  diffSitemaps,
  getDocsOriginForVariant,
  readSnapshotFile
} from './submit-indexnow.mjs';

// data.zz.baidu.com only serves a valid certificate for other domains; HTTP is required.
export const BAIDU_PUSH_ENDPOINT = 'http://data.zz.baidu.com/urls';
export const MAX_URLS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;

export function redactToken(message, token) {
  let text = String(message || '');
  text = text.replace(/([?&]token=)[^&\s]+/gi, '$1<redacted>');
  if (token) {
    text = text.replaceAll(token, '<redacted>');
  }
  return text;
}

function confirmBaiduAcceptance(rawText, requestedCount, token) {
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new Error('Baidu push returned non-JSON response');
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Baidu push returned unexpected JSON payload');
  }

  if (Object.hasOwn(body, 'error') && body.error !== undefined && body.error !== null) {
    const detail =
      typeof body.message === 'string' && body.message.trim() ? `: ${body.message.trim()}` : '';
    throw new Error(redactToken(`Baidu push API error ${body.error}${detail}`, token));
  }

  if (
    typeof body.success !== 'number' ||
    !Number.isInteger(body.success) ||
    body.success < 0 ||
    body.success > requestedCount
  ) {
    throw new Error(`Baidu push returned invalid success count: ${String(body.success)}`);
  }

  if (typeof body.remain !== 'number' || !Number.isInteger(body.remain) || body.remain < 0) {
    throw new Error(`Baidu push returned invalid remain count: ${String(body.remain)}`);
  }

  if (body.not_same_site !== undefined && !Array.isArray(body.not_same_site)) {
    throw new Error('Baidu push returned malformed not_same_site field');
  }
  if (body.not_valid !== undefined && !Array.isArray(body.not_valid)) {
    throw new Error('Baidu push returned malformed not_valid field');
  }

  const notSameSite = Array.isArray(body.not_same_site) ? body.not_same_site.length : 0;
  const notValid = Array.isArray(body.not_valid) ? body.not_valid.length : 0;

  if (body.success !== requestedCount || notSameSite > 0 || notValid > 0) {
    throw new Error(
      `Baidu push accepted ${body.success} of ${requestedCount} URL(s) (remain=${body.remain}, not_same_site=${notSameSite}, not_valid=${notValid})`
    );
  }

  return { submitted: body.success, remain: body.remain };
}

export async function postBaiduPush({
  site,
  token,
  urls,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error('postBaiduPush requires at least one URL');
  }
  if (urls.length > MAX_URLS) {
    throw new Error(`Baidu push single batch limit is ${MAX_URLS}, received ${urls.length}`);
  }
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    throw new Error('BAIDU_PUSH_TOKEN is required to submit URLs');
  }

  const targetUrl = `${BAIDU_PUSH_ENDPOINT}?site=${encodeURIComponent(site)}&token=${encodeURIComponent(cleanToken)}`;
  // POST is single-shot (no blind retry) so ambiguous timeouts never consume duplicate daily quota.
  let response;
  try {
    response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'user-agent': 'FastGPT-Docs-BaiduPush-CI/1.0'
      },
      body: `${urls.join('\n')}\n`,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new Error(redactToken(error.message, cleanToken));
  }

  const rawText = await response.text().catch(() => '');
  if (!response.ok) {
    const detail = rawText.trim().slice(0, 200);
    throw new Error(
      redactToken(`Baidu push HTTP ${response.status}${detail ? `: ${detail}` : ''}`, cleanToken)
    );
  }

  const confirmed = confirmBaiduAcceptance(rawText, urls.length, cleanToken);
  return { httpStatus: response.status, ...confirmed };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch } = options;
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      diff: { type: 'boolean' },
      submit: { type: 'boolean' },
      before: { type: 'string' },
      after: { type: 'string' },
      urls: { type: 'string' },
      'dry-run': { type: 'boolean' }
    }
  });

  const modes = ['diff', 'submit'].filter((name) => values[name]);
  if (modes.length !== 1) throw new Error('Specify exactly one mode: --diff or --submit');
  const mode = modes[0];
  const dryRun = Boolean(values['dry-run']);

  const baseUrl = getDocsOriginForVariant('cn');
  const host = new URL(baseUrl).hostname;
  const token = String(env.BAIDU_PUSH_TOKEN ?? '').trim();

  if (!dryRun && !token) {
    console.log('[docs-baidu-push] skipped: BAIDU_PUSH_TOKEN is not configured');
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
    // Baidu ordinary push indexes live pages only; omit removed URLs.
    urls = collectUniqueUrls([...diff.added, ...diff.modified], host, MAX_URLS);
  } else {
    if (!values.urls) throw new Error('--submit requires --urls "..."');
    const rawList = values.urls.split(/[\s,]+/).filter(Boolean);
    if (rawList.length === 0) throw new Error('--urls must contain at least one URL');
    urls = collectUniqueUrls(rawList, host, MAX_URLS);
  }

  if (urls.length === 0) {
    console.log(`[docs-baidu-push] mode=${mode} status=skipped planned=0`);
    return 0;
  }

  if (dryRun) {
    console.log(`[docs-baidu-push] mode=${mode} status=dry-run planned=${urls.length}`);
    for (const sample of urls.slice(0, 10)) console.log(`  - ${sample}`);
    return 0;
  }

  const confirmation = await postBaiduPush({ site: baseUrl, token, urls, fetchImpl });
  console.log(
    `[docs-baidu-push] mode=${mode} status=submitted http=${confirmation.httpStatus} submitted=${confirmation.submitted} remain=${confirmation.remain}`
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
      console.error(
        `[docs-baidu-push] ${redactToken(error.message, process.env.BAIDU_PUSH_TOKEN)}`
      );
      process.exitCode = 1;
    }
  );
}
