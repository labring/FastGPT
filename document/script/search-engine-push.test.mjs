import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  MAX_RECEIPT_BYTES,
  MAX_SITEMAP_BYTES,
  fetchTextWithRetry,
  isValidLastmod,
  main as runIndexNowCli,
  parseSitemapXml,
  postIndexNow,
  readPushReportFile,
  restorePriorAttemptState
} from './submit-indexnow.mjs';
import { findMatchingRolloutRevision, waitForPinnedRollout } from './wait-docs-rollout.mjs';

const require = createRequire(import.meta.url);
const { NextRequest, NextResponse } = require('next/server');
const docsLocale = require('../lib/docs-locale.js');
const { DOCS_INDEXNOW_KEYS } = docsLocale;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const documentRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(documentRoot, '..');

function loadMiddlewareForEnv(env = {}) {
  const filename = path.join(documentRoot, 'middleware.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX
    },
    fileName: filename
  });
  const imports = {
    'fumadocs-core/i18n': { createI18nMiddleware: () => () => NextResponse.next() },
    '@/lib/i18n': {
      defaultHomePath: '/guide/getting-started',
      i18n: { defaultLanguage: 'zh-CN', languages: ['zh-CN', 'en'] }
    },
    '@/lib/docs-locale': docsLocale,
    '@/data/doc-last-modified.json': require('../data/doc-last-modified.json'),
    'next/server': { NextResponse }
  };
  const exportsObj = {};
  vm.runInNewContext(
    outputText,
    {
      exports: exportsObj,
      require: (id) => {
        assert.ok(Object.hasOwn(imports, id), `Unexpected middleware import: ${id}`);
        return imports[id];
      },
      process: { env, cwd: () => documentRoot },
      URL,
      Headers,
      Response
    },
    { filename }
  );
  return exportsObj;
}

function buildSitemapXml(entries) {
  const body = entries
    .map(
      ({ loc, lastmod }) =>
        `  <url>\n    <loc>${loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </url>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
}

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    return await fn(origin);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function createRedirectingFetch(routeTable) {
  return (rawUrl, init) => {
    const parsed = new URL(String(rawUrl));
    const targetOrigin = routeTable[parsed.origin];
    if (!targetOrigin) {
      throw new Error(`Unexpected outbound request to ${parsed.origin}`);
    }
    return fetch(`${targetOrigin}${parsed.pathname}${parsed.search}`, init);
  };
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`);
}

test('DOCS_INDEXNOW_KEYS defines distinct 32-hex keys for cn and io', () => {
  assert.match(DOCS_INDEXNOW_KEYS.cn, /^[0-9a-f]{32}$/);
  assert.match(DOCS_INDEXNOW_KEYS.io, /^[0-9a-f]{32}$/);
  assert.notEqual(DOCS_INDEXNOW_KEYS.cn, DOCS_INDEXNOW_KEYS.io);
});

test('docs root layout emits applicable-device only for zh-CN locale', () => {
  const layoutSource = fs.readFileSync(
    path.join(documentRoot, 'app', '[lang]', 'layout.tsx'),
    'utf8'
  );
  assert.match(
    layoutSource,
    /locale === 'zh-CN' \? \{ other: \{ 'applicable-device': 'pc,mobile' \} \} : \{\}/
  );
});

test('middleware enforces strict canonical host + build variant matrix with real NextRequest/NextResponse (36 combinations)', async () => {
  const variants = [
    { name: 'cn', env: { DOCS_SITE_VARIANT: 'cn', NEXT_PUBLIC_DOCS_SITE_VARIANT: 'cn' } },
    { name: 'io', env: { DOCS_SITE_VARIANT: 'io', NEXT_PUBLIC_DOCS_SITE_VARIANT: 'io' } },
    { name: 'preview', env: {} }
  ];
  const hosts = [
    'doc.fastgpt.cn',
    'doc.fastgpt.io',
    'doc.fastgpt.in',
    'doc.tryfastgpt.ai',
    'localhost:3000',
    'preview.example.com'
  ];
  const keyPaths = [
    { keyName: 'cn', key: DOCS_INDEXNOW_KEYS.cn, pathname: `/${DOCS_INDEXNOW_KEYS.cn}.txt` },
    { keyName: 'io', key: DOCS_INDEXNOW_KEYS.io, pathname: `/${DOCS_INDEXNOW_KEYS.io}.txt` }
  ];

  for (const variant of variants) {
    const { default: middleware, config } = loadMiddlewareForEnv(variant.env);
    assert.ok(Array.isArray(config?.matcher) && config.matcher.length > 0);

    for (const { pathname } of keyPaths) {
      // Verify Next.js middleware matcher does not exclude /<key>.txt.
      const matcherRegex = new RegExp(`^${config.matcher[0]}$`);
      assert.ok(matcherRegex.test(pathname), `matcher must include ${pathname}`);
    }

    for (const host of hosts) {
      for (const { keyName, key, pathname } of keyPaths) {
        const res = middleware(
          new NextRequest(`https://${host}${pathname}`, { headers: { host } })
        );
        const shouldAllow =
          (variant.name === 'cn' && host === 'doc.fastgpt.cn' && keyName === 'cn') ||
          (variant.name === 'io' && host === 'doc.fastgpt.io' && keyName === 'io');

        assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
        if (shouldAllow) {
          assert.equal(res.status, 200, `Expected 200 for ${variant.name} + ${host} + ${keyName}`);
          assert.equal(await res.text(), key);
          assert.equal(
            res.headers.get('cache-control'),
            'public, max-age=3600, stale-while-revalidate=86400'
          );
        } else {
          assert.equal(res.status, 404, `Expected 404 for ${variant.name} + ${host} + ${keyName}`);
          assert.equal(await res.text(), 'Not Found');
          assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
        }
      }
    }
  }
});

test('parseSitemapXml and isValidLastmod enforce strict XML tags and real calendar dates', () => {
  assert.equal(isValidLastmod('2024-02-29'), true);
  assert.equal(isValidLastmod('2024-02-29T23:59:59+08:00'), true);
  assert.equal(isValidLastmod('2026-02-30'), false);
  assert.equal(isValidLastmod('2025-02-29'), false);
  assert.equal(isValidLastmod('2026-04-31T10:00:00Z'), false);
  assert.equal(isValidLastmod('2026-01-01T25:00:00Z'), false);
  assert.equal(isValidLastmod('2026-01-01T12:00:00+25:00'), false);

  assert.throws(
    () =>
      parseSitemapXml(
        '<html><body>503 Service Unavailable</body></html>',
        'https://doc.fastgpt.cn'
      ),
    /missing complete <urlset>/
  );
  assert.throws(
    () => parseSitemapXml('<urlset></urlset>', 'https://doc.fastgpt.cn'),
    /contains no URLs/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<sitemapindex><sitemap><loc>https://doc.fastgpt.cn/s1.xml</loc></sitemap></sitemapindex>',
        'https://doc.fastgpt.cn'
      ),
    /Unexpected <sitemapindex>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc></url><url><loc>https://doc.fastgpt.cn/b</loc></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /mismatched <url> tags/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.io/guide/a</loc></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /cross-host/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-02-30</lastmod></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /Invalid sitemap <lastmod>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-01-01</url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /malformed or duplicate <lastmod>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-01-01</lastmod><lastmod>2026-01-02</lastmod></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /malformed or duplicate <lastmod>/
  );
});

test('remote response readers enforce strict byte caps and nonRetryable behavior on GET and POST', async () => {
  const chunkSize = 64 * 1024;
  const totalChunks = 256; // 16 MiB total if fully sent
  let getHugeAttempts = 0;
  let get503OversizedAttempts = 0;
  let bytesWrittenOnStream = 0;
  let postAttempts = 0;

  await withMockServer(
    (req, res) => {
      if (req.method === 'GET' && req.url.startsWith('/huge-stream.xml')) {
        getHugeAttempts += 1;
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        const chunk = Buffer.alloc(chunkSize, 0x61);
        let sent = 0;
        const pump = () => {
          while (sent < totalChunks) {
            if (res.destroyed) return;
            sent += 1;
            bytesWrittenOnStream += chunk.byteLength;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
        return;
      }

      if (req.method === 'GET' && req.url.startsWith('/huge-header.xml')) {
        res.writeHead(200, {
          'content-type': 'application/xml; charset=utf-8',
          'content-length': String(MAX_SITEMAP_BYTES + 1024)
        });
        res.end();
        return;
      }

      if (req.method === 'GET' && req.url.startsWith('/oversized-503.xml')) {
        get503OversizedAttempts += 1;
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('z'.repeat(MAX_RECEIPT_BYTES + 4096));
        return;
      }

      if (req.method === 'POST' && req.url === '/indexnow-oversized-202') {
        postAttempts += 1;
        res.writeHead(202, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('x'.repeat(MAX_RECEIPT_BYTES + 4096));
        return;
      }

      if (req.method === 'POST' && req.url === '/indexnow-oversized-503') {
        postAttempts += 1;
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('e'.repeat(MAX_RECEIPT_BYTES + 4096));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    },
    async (origin) => {
      // 1. Streaming 16 MiB sitemap aborts on attempt 1 without consuming 16 MiB.
      await assert.rejects(
        () =>
          fetchTextWithRetry(`${origin}/huge-stream.xml`, {
            retries: 2,
            retryDelayMs: 1,
            maxBytes: 256 * 1024
          }),
        (err) => err.code === 'RESPONSE_TOO_LARGE' && /exceeds maximum size/.test(err.message)
      );
      assert.equal(getHugeAttempts, 1, 'oversized sitemap response must not be retried');
      assert.ok(
        bytesWrittenOnStream < 8 * 1024 * 1024,
        `expected stream to abort well before 16 MiB, wrote ${bytesWrittenOnStream} bytes`
      );

      // 2. Content-Length pre-check rejects immediately.
      await assert.rejects(
        () =>
          fetchTextWithRetry(`${origin}/huge-header.xml`, {
            retries: 2,
            retryDelayMs: 1
          }),
        (err) => err.code === 'RESPONSE_TOO_LARGE' && /content-length/.test(err.message)
      );

      // 3. GET 503 with >16 KiB error body preserves nonRetryable (1 attempt, not 3).
      await assert.rejects(
        () =>
          fetchTextWithRetry(`${origin}/oversized-503.xml`, {
            retries: 2,
            retryDelayMs: 1
          }),
        (err) =>
          err.status === 503 &&
          err.code === 'RESPONSE_TOO_LARGE' &&
          err.nonRetryable === true &&
          /error body exceeded/.test(err.message)
      );
      assert.equal(get503OversizedAttempts, 1, 'oversized GET 503 error body must not be retried');

      // 4. Oversized 202 receipt preserves observed HTTP 202 and marks outcome unknown.
      await assert.rejects(
        () =>
          postIndexNow({
            host: 'doc.fastgpt.cn',
            key: DOCS_INDEXNOW_KEYS.cn,
            keyLocation: `https://doc.fastgpt.cn/${DOCS_INDEXNOW_KEYS.cn}.txt`,
            urls: ['https://doc.fastgpt.cn/guide/a'],
            fetchImpl: (_url, init) => fetch(`${origin}/indexnow-oversized-202`, init)
          }),
        (err) =>
          err.outcome === 'unknown' && err.httpStatus === 202 && err.code === 'RESPONSE_TOO_LARGE'
      );

      // 5. Oversized 503 error body marks outcome failed with HTTP 503.
      await assert.rejects(
        () =>
          postIndexNow({
            host: 'doc.fastgpt.cn',
            key: DOCS_INDEXNOW_KEYS.cn,
            keyLocation: `https://doc.fastgpt.cn/${DOCS_INDEXNOW_KEYS.cn}.txt`,
            urls: ['https://doc.fastgpt.cn/guide/a'],
            fetchImpl: (_url, init) => fetch(`${origin}/indexnow-oversized-503`, init)
          }),
        (err) =>
          err.outcome === 'failed' &&
          err.httpStatus === 503 &&
          /IndexNow HTTP 503: \(response body exceeded \d+ bytes\)/.test(err.message)
      );
      assert.equal(postAttempts, 2, 'each POST must execute single-shot without blind retry');
    }
  );
});

test('Re-run all jobs with changing timestamps recovers after 503 and deduplicates after success via stable run_id', async () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'build-docs.yml'),
    'utf8'
  );
  const uploadNameMatch = workflow.match(/name:\s*(docs-search-push-[^\n]+)/);
  const downloadPatternMatch = workflow.match(/pattern:\s*(docs-search-push-[^\n]+)/);
  const releaseMatch = workflow.match(/--release\s+"([^"]+)"/);
  assert.ok(uploadNameMatch && downloadPatternMatch && releaseMatch);

  const renderTemplate = (template, { suffix, runId, attempt, datetime }) =>
    template
      .replaceAll('${{ matrix.domain_config.suffix }}', suffix)
      .replaceAll('${{ github.run_id }}', String(runId))
      .replaceAll('${{ github.run_attempt }}', String(attempt))
      .replaceAll('${{ needs.generate-timestamp.outputs.datetime }}', datetime);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-docs-full-rerun-'));
  let livePhase = 'before';
  let indexNowStatus = 503;
  const indexNowPayloads = [];

  const beforeXml = buildSitemapXml([
    { loc: 'https://doc.fastgpt.cn/guide/a', lastmod: '2026-12-01T00:00:00Z' },
    { loc: 'https://doc.fastgpt.cn/guide/removed', lastmod: '2026-12-01T00:00:00Z' }
  ]);
  const afterEntries = [
    { loc: 'https://doc.fastgpt.cn/guide/a', lastmod: '2026-12-12T00:00:00Z' },
    ...Array.from({ length: 101 }, (_, idx) => ({
      loc: `https://doc.fastgpt.cn/guide/new-${idx + 1}`,
      lastmod: '2026-12-12T00:00:00Z'
    }))
  ];
  const afterXml = buildSitemapXml(afterEntries);

  try {
    await withMockServer(
      async (req, res) => {
        if (req.method === 'GET' && req.url.startsWith('/sitemap.xml')) {
          res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
          res.end(livePhase === 'before' ? beforeXml : afterXml);
          return;
        }
        if (req.method === 'POST' && req.url === '/indexnow') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          indexNowPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(indexNowStatus, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(indexNowStatus === 202 ? '' : 'Service Temporarily Unavailable');
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
      },
      async (origin) => {
        const fetchImpl = createRedirectingFetch({
          'https://doc.fastgpt.cn': origin,
          'https://api.indexnow.org': origin
        });
        const runId = 48990001;
        const artifactsRoot = path.join(tmpDir, 'artifacts');

        // Helper mimicking actions/download-artifact@v4 pattern matching across attempts.
        const downloadMatchingArtifacts = (pattern, destDir) => {
          fs.mkdirSync(destDir, { recursive: true });
          const regex = globToRegExp(pattern);
          const matched = fs.readdirSync(artifactsRoot).filter((name) => regex.test(name));
          for (const name of matched) {
            fs.cpSync(path.join(artifactsRoot, name), path.join(destDir, name), {
              recursive: true
            });
          }
          return matched;
        };

        // --- Attempt 1 (datetime T1): deploy new image, IndexNow returns explicit 503 ---
        const attempt1Ctx = { suffix: 'cn', runId, attempt: 1, datetime: '20261212100000' };
        const attempt1ArtifactName = renderTemplate(uploadNameMatch[1].trim(), attempt1Ctx);
        const attempt1Release = renderTemplate(releaseMatch[1], attempt1Ctx);
        const attempt1Dir = path.join(artifactsRoot, attempt1ArtifactName);

        assert.equal(
          await runIndexNowCli(
            [
              '--snapshot',
              '--variant',
              'cn',
              '--out',
              path.join(attempt1Dir, 'before.json'),
              '--keep-existing'
            ],
            { fetchImpl, retryDelayMs: 1, stamp: 1 }
          ),
          0
        );

        livePhase = 'after';
        assert.equal(
          await runIndexNowCli(
            ['--snapshot', '--variant', 'cn', '--out', path.join(attempt1Dir, 'after.json')],
            { fetchImpl, retryDelayMs: 1, stamp: 2 }
          ),
          0
        );

        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                path.join(attempt1Dir, 'before.json'),
                '--after',
                path.join(attempt1Dir, 'after.json'),
                '--release',
                attempt1Release,
                '--report',
                path.join(attempt1Dir, 'indexnow-report.json')
              ],
              { fetchImpl }
            ),
          /IndexNow HTTP 503/
        );
        assert.equal(indexNowPayloads.length, 1);
        assert.equal(indexNowPayloads[0].urlList.length, 103);
        const failedReport = readPushReportFile(path.join(attempt1Dir, 'indexnow-report.json'));
        assert.equal(failedReport.engines.indexnow.status, 'failed');
        assert.equal(failedReport.engines.indexnow.httpStatus, 503);
        assert.equal(failedReport.engines.indexnow.submitted, 0);

        // --- Attempt 2 ("Re-run all jobs" -> NEW datetime T2, same run_id, new image already live) ---
        indexNowStatus = 202;
        const attempt2Ctx = { suffix: 'cn', runId, attempt: 2, datetime: '20261212101500' };
        const attempt2Pattern = renderTemplate(downloadPatternMatch[1].trim(), attempt2Ctx);
        const attempt2Release = renderTemplate(releaseMatch[1], attempt2Ctx);
        const attempt2ArtifactName = renderTemplate(uploadNameMatch[1].trim(), attempt2Ctx);
        const attempt2PrevDir = path.join(tmpDir, 'prev-attempt-2');
        const attempt2WorkDir = path.join(tmpDir, 'work-attempt-2');

        const matchedForAttempt2 = downloadMatchingArtifacts(attempt2Pattern, attempt2PrevDir);
        assert.deepEqual(
          matchedForAttempt2,
          [attempt1ArtifactName],
          'Re-run all jobs with a new datetime must still match attempt-1 artifact by run_id'
        );

        assert.deepEqual(
          restorePriorAttemptState({
            variant: 'cn',
            fromDir: attempt2PrevDir,
            outDir: attempt2WorkDir
          }),
          { restoredBefore: true, restoredReport: true }
        );

        assert.equal(
          await runIndexNowCli(
            [
              '--snapshot',
              '--variant',
              'cn',
              '--out',
              path.join(attempt2WorkDir, 'before.json'),
              '--keep-existing'
            ],
            { fetchImpl, retryDelayMs: 1, stamp: 3 }
          ),
          0
        );
        assert.equal(
          await runIndexNowCli(
            ['--snapshot', '--variant', 'cn', '--out', path.join(attempt2WorkDir, 'after.json')],
            { fetchImpl, retryDelayMs: 1, stamp: 4 }
          ),
          0
        );

        assert.equal(
          await runIndexNowCli(
            [
              '--diff',
              '--variant',
              'cn',
              '--before',
              path.join(attempt2WorkDir, 'before.json'),
              '--after',
              path.join(attempt2WorkDir, 'after.json'),
              '--release',
              attempt2Release,
              '--prev-report',
              path.join(attempt2WorkDir, 'prev-report.json'),
              '--report',
              path.join(attempt2WorkDir, 'indexnow-report.json')
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(indexNowPayloads.length, 2, 'full re-run after 503 must submit all 103 URLs');
        assert.equal(indexNowPayloads[1].urlList.length, 103);
        const succeededReport = readPushReportFile(
          path.join(attempt2WorkDir, 'indexnow-report.json')
        );
        assert.equal(succeededReport.engines.indexnow.status, 'submitted');
        assert.equal(succeededReport.engines.indexnow.httpStatus, 202);
        assert.equal(succeededReport.engines.indexnow.submitted, 103);

        // Persist attempt-2 artifact.
        const attempt2ArtifactDir = path.join(artifactsRoot, attempt2ArtifactName);
        fs.mkdirSync(attempt2ArtifactDir, { recursive: true });
        for (const name of ['before.json', 'after.json', 'indexnow-report.json']) {
          fs.copyFileSync(path.join(attempt2WorkDir, name), path.join(attempt2ArtifactDir, name));
        }

        // --- Attempt 3 ("Re-run all jobs" -> NEW datetime T3, same run_id) must deduplicate ---
        const attempt3Ctx = { suffix: 'cn', runId, attempt: 3, datetime: '20261212103000' };
        const attempt3Pattern = renderTemplate(downloadPatternMatch[1].trim(), attempt3Ctx);
        const attempt3Release = renderTemplate(releaseMatch[1], attempt3Ctx);
        const attempt3PrevDir = path.join(tmpDir, 'prev-attempt-3');
        const attempt3WorkDir = path.join(tmpDir, 'work-attempt-3');

        const matchedForAttempt3 = downloadMatchingArtifacts(attempt3Pattern, attempt3PrevDir);
        assert.equal(matchedForAttempt3.length, 2);

        assert.equal(
          await runIndexNowCli(
            [
              '--restore',
              '--variant',
              'cn',
              '--from-dir',
              attempt3PrevDir,
              '--out-dir',
              attempt3WorkDir
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(
          await runIndexNowCli(
            [
              '--diff',
              '--variant',
              'cn',
              '--before',
              path.join(attempt3WorkDir, 'before.json'),
              '--after',
              path.join(attempt2ArtifactDir, 'after.json'),
              '--release',
              attempt3Release,
              '--prev-report',
              path.join(attempt3WorkDir, 'prev-report.json'),
              '--report',
              path.join(attempt3WorkDir, 'indexnow-report.json')
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(
          indexNowPayloads.length,
          2,
          'full re-run with new datetime after success must not duplicate POST'
        );

        // --- Standalone manual --replay from attempt-1 failed manifest ---
        const manualReplayReport = path.join(tmpDir, 'manual-replayed.json');
        assert.equal(
          await runIndexNowCli(
            [
              '--replay',
              '--manifest',
              path.join(attempt1Dir, 'indexnow-report.json'),
              '--report',
              manualReplayReport
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(indexNowPayloads.length, 3);
        assert.equal(readPushReportFile(manualReplayReport).engines.indexnow.status, 'submitted');

        // Manual --submit --urls dry-run works for io too.
        assert.equal(
          await runIndexNowCli(
            [
              '--submit',
              '--variant',
              'io',
              '--urls',
              'https://doc.fastgpt.io/guide/getting-started',
              '--dry-run'
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(indexNowPayloads.length, 3);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('server disconnect after receiving full POST body records unknown outcome, pauses automatic rerun, and requires --force to replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-docs-unknown-'));
  let mode = 'drop-after-body';
  const receivedBodies = [];

  try {
    await withMockServer(
      async (req, res) => {
        if (req.method === 'POST' && req.url === '/indexnow') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));

          if (mode === 'drop-after-body') {
            // Server received the full POST payload, then dropped the socket without sending a reply.
            req.socket.destroy();
            return;
          }
          if (mode === 'oversized-202') {
            res.writeHead(202, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('y'.repeat(MAX_RECEIPT_BYTES + 2048));
            return;
          }
          res.writeHead(202, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('');
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
      },
      async (origin) => {
        const fetchImpl = createRedirectingFetch({
          'https://api.indexnow.org': origin
        });
        const beforeFile = path.join(tmpDir, 'before.json');
        const afterFile = path.join(tmpDir, 'after.json');
        fs.writeFileSync(
          beforeFile,
          JSON.stringify({ 'https://doc.fastgpt.cn/guide/a': '2026-12-01T00:00:00Z' })
        );
        fs.writeFileSync(
          afterFile,
          JSON.stringify({
            'https://doc.fastgpt.cn/guide/a': '2026-12-01T00:00:00Z',
            'https://doc.fastgpt.cn/guide/new-doc': '2026-12-12T00:00:00Z'
          })
        );

        const release = 'cn-run-777001';
        const attempt1ReportPath = path.join(tmpDir, 'attempt-1-report.json');

        // 1. Disconnect after body -> recorded as 'unknown' (NOT 'failed'), httpStatus=null, submitted=null.
        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                beforeFile,
                '--after',
                afterFile,
                '--release',
                release,
                '--report',
                attempt1ReportPath
              ],
              { fetchImpl }
            ),
          /outcome unknown/
        );
        assert.equal(receivedBodies.length, 1);
        const unknownReport = readPushReportFile(attempt1ReportPath);
        assert.equal(unknownReport.engines.indexnow.status, 'unknown');
        assert.equal(unknownReport.engines.indexnow.httpStatus, null);
        assert.equal(unknownReport.engines.indexnow.submitted, null);
        assert.deepEqual(unknownReport.urls, ['https://doc.fastgpt.cn/guide/new-doc']);

        // 2. Automatic re-run with --prev-report MUST PAUSE and NOT send a second POST!
        mode = 'accept-202';
        const attempt2ReportPath = path.join(tmpDir, 'attempt-2-report.json');
        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                beforeFile,
                '--after',
                afterFile,
                '--release',
                release,
                '--prev-report',
                attempt1ReportPath,
                '--report',
                attempt2ReportPath
              ],
              { fetchImpl }
            ),
          (err) => err.code === 'OUTCOME_UNKNOWN_PAUSED' && /--force/.test(err.message)
        );
        assert.equal(
          receivedBodies.length,
          1,
          'automatic rerun must not duplicate POST after unknown outcome'
        );
        assert.equal(readPushReportFile(attempt2ReportPath).engines.indexnow.status, 'unknown');

        // 3. Manual --replay without --force also pauses with zero duplicate POST.
        await assert.rejects(
          () => runIndexNowCli(['--replay', '--manifest', attempt1ReportPath], { fetchImpl }),
          (err) => err.code === 'OUTCOME_UNKNOWN_PAUSED'
        );
        assert.equal(receivedBodies.length, 1);

        // 4. Explicit operator --replay --force sends the POST and updates report to submitted.
        const forcedReportPath = path.join(tmpDir, 'forced-replay-report.json');
        assert.equal(
          await runIndexNowCli(
            ['--replay', '--manifest', attempt1ReportPath, '--report', forcedReportPath, '--force'],
            { fetchImpl }
          ),
          0
        );
        assert.equal(receivedBodies.length, 2);
        const forcedReport = readPushReportFile(forcedReportPath);
        assert.equal(forcedReport.engines.indexnow.status, 'submitted');
        assert.equal(forcedReport.engines.indexnow.httpStatus, 202);
        assert.equal(forcedReport.engines.indexnow.submitted, 1);

        // 5. Post-2xx oversized receipt preserves httpStatus=202 with status='unknown' and pauses rerun.
        mode = 'oversized-202';
        const oversized202ReportPath = path.join(tmpDir, 'oversized-202-report.json');
        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                beforeFile,
                '--after',
                afterFile,
                '--release',
                'cn-run-777002',
                '--report',
                oversized202ReportPath
              ],
              { fetchImpl }
            ),
          (err) => err.outcome === 'unknown' && err.httpStatus === 202
        );
        const persisted202Unknown = readPushReportFile(oversized202ReportPath);
        assert.equal(persisted202Unknown.engines.indexnow.status, 'unknown');
        assert.equal(persisted202Unknown.engines.indexnow.httpStatus, 202);
        assert.equal(persisted202Unknown.engines.indexnow.submitted, null);

        // 6. Local report write failure after remote HTTP 202 does NOT misclassify remote submission as failed.
        mode = 'accept-202';
        const unwritableDirAsReport = path.join(tmpDir, 'dir-not-file');
        fs.mkdirSync(unwritableDirAsReport);
        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                beforeFile,
                '--after',
                afterFile,
                '--release',
                'cn-run-777003',
                '--report',
                unwritableDirAsReport
              ],
              { fetchImpl }
            ),
          (err) =>
            err.code === 'REPORT_WRITE_FAILED' &&
            err.httpStatus === 202 &&
            err.submitted === 1 &&
            /remote submission succeeded/.test(err.message)
        );
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wait-docs-rollout binds rollout status to the exact target image revision and detects drift', async () => {
  const targetImage = 'ghcr.io/labring/fastgpt-docs:cn-20261212100000';
  const otherImage = 'ghcr.io/labring/fastgpt-docs:cn-20261212100100';

  const makeDeployment = ({ generation, observedGeneration, revision, image }) => ({
    metadata: {
      name: 'fastgpt-docs',
      uid: 'dep-uid-1',
      generation,
      annotations: revision ? { 'deployment.kubernetes.io/revision': String(revision) } : {}
    },
    spec: {
      template: {
        spec: {
          containers: [{ name: 'fastgpt-docs', image }]
        }
      }
    },
    status: { observedGeneration }
  });

  const makeRs = ({ ownerUid = 'dep-uid-1', revision, image }) => ({
    metadata: {
      ownerReferences: [{ kind: 'Deployment', name: 'fastgpt-docs', uid: ownerUid }],
      annotations: { 'deployment.kubernetes.io/revision': String(revision) }
    },
    spec: {
      template: {
        spec: {
          containers: [{ name: 'fastgpt-docs', image }]
        }
      }
    }
  });

  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 12,
        observedGeneration: 11,
        revision: 11,
        image: targetImage
      }),
      replicaSets: [],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'waiting_generation'
  );

  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 12,
        observedGeneration: 12,
        revision: 12,
        image: targetImage
      }),
      replicaSets: [makeRs({ ownerUid: 'other-dep-uid', revision: 12, image: targetImage })],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'waiting_replicaset'
  );

  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 13,
        observedGeneration: 13,
        revision: 13,
        image: otherImage
      }),
      replicaSets: [makeRs({ revision: 13, image: otherImage })],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'image_mismatch'
  );

  let pollStep = 0;
  const kubectlCalls = [];
  const res = await waitForPinnedRollout({
    deploymentName: 'fastgpt-docs',
    containerName: 'fastgpt-docs',
    targetImage,
    timeoutSeconds: 300,
    reconcileTimeoutMs: 5000,
    pollIntervalMs: 1,
    execKubectl: (args) => {
      kubectlCalls.push(args);
      if (args[0] === 'get' && args[1] === 'deployment/fastgpt-docs') {
        pollStep += 1;
        return JSON.stringify(
          makeDeployment({
            generation: 12,
            observedGeneration: pollStep === 1 ? 11 : 12,
            revision: pollStep === 1 ? 11 : 12,
            image: targetImage
          })
        );
      }
      if (args[0] === 'get' && args[1] === 'rs') {
        return JSON.stringify({
          items: [makeRs({ revision: 12, image: targetImage })]
        });
      }
      if (args[0] === 'rollout' && args[1] === 'status') {
        return 'deployment "fastgpt-docs" successfully rolled out\n';
      }
      throw new Error(`Unexpected kubectl args: ${args.join(' ')}`);
    }
  });
  assert.deepEqual(res, { revision: '12', image: targetImage });
  const rolloutCall = kubectlCalls.find((args) => args[0] === 'rollout');
  assert.deepEqual(rolloutCall, [
    'rollout',
    'status',
    'deployment/fastgpt-docs',
    '--revision=12',
    '--timeout=300s'
  ]);

  let getDepCount = 0;
  await assert.rejects(
    () =>
      waitForPinnedRollout({
        deploymentName: 'fastgpt-docs',
        containerName: 'fastgpt-docs',
        targetImage,
        reconcileTimeoutMs: 5000,
        pollIntervalMs: 1,
        execKubectl: (args) => {
          if (args[0] === 'get' && args[1] === 'deployment/fastgpt-docs') {
            getDepCount += 1;
            return JSON.stringify(
              makeDeployment({
                generation: getDepCount === 1 ? 12 : 13,
                observedGeneration: getDepCount === 1 ? 12 : 13,
                revision: getDepCount === 1 ? 12 : 13,
                image: getDepCount === 1 ? targetImage : otherImage
              })
            );
          }
          if (args[0] === 'get' && args[1] === 'rs') {
            return JSON.stringify({ items: [makeRs({ revision: 12, image: targetImage })] });
          }
          return 'ok';
        }
      }),
    /drifted after rollout/
  );
});

test('build-docs workflow binds artifacts and release dedupe to stable github.run_id while keeping concurrency and revision-pinned rollout', () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'build-docs.yml'),
    'utf8'
  );

  const initTimeIdx = workflow.indexOf('node document/script/initDocTime.js');
  const rewriteIdx = workflow.indexOf('Rewrite image paths');
  assert.ok(workflow.includes('fetch-depth: 0'), 'build-images must fetch full git history');
  assert.ok(
    initTimeIdx > 0 && rewriteIdx > initTimeIdx,
    'initDocTime.js must run before Rewrite image paths'
  );

  assert.equal(workflow.includes('submit-baidu.mjs'), false);
  assert.equal(workflow.includes('DOC_BAIDU_PUSH_TOKEN'), false);
  assert.equal(workflow.includes('data.zz.baidu.com'), false);

  assert.match(
    workflow,
    /group:\s*fastgpt-docs-deploy-\$\{\{\s*matrix\.domain_config\.suffix\s*\}\}/
  );
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.ok(workflow.includes('node document/script/wait-docs-rollout.mjs'));

  assert.ok(workflow.includes('actions: read'));
  assert.ok(workflow.includes('actions/download-artifact@v4'));
  assert.ok(workflow.includes('actions/upload-artifact@v4'));
  assert.ok(
    workflow.includes(
      'pattern: docs-search-push-${{ matrix.domain_config.suffix }}-run-${{ github.run_id }}-attempt-*'
    )
  );
  assert.ok(
    workflow.includes(
      'name: docs-search-push-${{ matrix.domain_config.suffix }}-run-${{ github.run_id }}-attempt-${{ github.run_attempt }}'
    )
  );
  assert.ok(
    workflow.includes('--release "${{ matrix.domain_config.suffix }}-run-${{ github.run_id }}"')
  );
  assert.ok(workflow.includes('submit-indexnow.mjs --restore'));
  assert.ok(workflow.includes('--keep-existing'));
  assert.ok(workflow.includes('--prev-report'));
  assert.ok(workflow.includes('--report'));
  assert.ok(workflow.includes('if: always()'));
});
