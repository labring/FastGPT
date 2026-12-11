import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  INDEXNOW_ENDPOINT,
  diffSitemaps,
  main as indexNowMain,
  parseSitemapXml,
  postIndexNow,
  readSnapshotFile
} from './submit-indexnow.mjs';
import {
  BAIDU_PUSH_ENDPOINT,
  main as baiduMain,
  postBaiduPush,
  redactToken
} from './submit-baidu.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { NextResponse } = require('next/server');
const {
  DOCS_INDEXNOW_KEYS,
  getFastGPTDocsOriginForLocale,
  resolveDocsSiteVariant
} = require('../lib/docs-locale.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOC_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DOC_ROOT, '..');

function loadMiddlewareModule(env = {}) {
  const filename = path.join(DOC_ROOT, 'middleware.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020
    }
  });
  const exports = {};
  const imports = {
    'fumadocs-core/i18n': {
      createI18nMiddleware: () => () => NextResponse.next()
    },
    '@/lib/i18n': {
      defaultHomePath: '/guide/getting-started',
      i18n: { defaultLanguage: 'zh-CN', languages: ['zh-CN', 'en'] }
    },
    '@/lib/docs-locale': {
      DOCS_INDEXNOW_KEYS,
      getFastGPTDocsOriginForLocale,
      resolveDocsSiteVariant
    },
    '@/data/doc-last-modified.json': {},
    'next/server': { NextResponse }
  };
  vm.runInNewContext(
    outputText,
    {
      exports,
      require: (id) => {
        assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`);
        return imports[id];
      },
      process: { env },
      URL,
      Headers,
      Response
    },
    { filename }
  );
  return exports.default;
}

function makeRequest(url, host) {
  const parsed = new URL(url);
  return {
    url: parsed.toString(),
    nextUrl: {
      pathname: parsed.pathname,
      search: parsed.search
    },
    headers: new Headers({ host }),
    cookies: { get: () => undefined }
  };
}

function buildUrlsetXml(entries) {
  const items = entries
    .map(
      ({ loc, lastmod }) =>
        `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>`;
}

test('DOCS_INDEXNOW_KEYS defines distinct 32-hex keys for cn and io', () => {
  assert.deepEqual(Object.keys(DOCS_INDEXNOW_KEYS).sort(), ['cn', 'io']);
  assert.match(DOCS_INDEXNOW_KEYS.cn, /^[a-f0-9]{32}$/);
  assert.match(DOCS_INDEXNOW_KEYS.io, /^[a-f0-9]{32}$/);
  assert.notEqual(DOCS_INDEXNOW_KEYS.cn, DOCS_INDEXNOW_KEYS.io);
});

test('docs root layout emits applicable-device only for zh-CN locale', () => {
  const layout = fs.readFileSync(path.join(DOC_ROOT, 'app/[lang]/layout.tsx'), 'utf8');
  assert.match(
    layout,
    /locale === 'zh-CN' \? \{ other: \{ 'applicable-device': 'pc,mobile' \} \} : \{\}/
  );
});

test('middleware enforces strict canonical host + build variant matrix (36 combinations)', async () => {
  const variants = ['cn', 'io', 'preview'];
  const hosts = [
    'doc.fastgpt.cn',
    'doc.fastgpt.io',
    'doc.fastgpt.in',
    'doc.tryfastgpt.ai',
    'localhost:3000',
    'preview.example.com'
  ];
  const keys = [
    ['cn', DOCS_INDEXNOW_KEYS.cn],
    ['io', DOCS_INDEXNOW_KEYS.io]
  ];

  let casesChecked = 0;
  for (const variant of variants) {
    const middleware = loadMiddlewareModule({ NEXT_PUBLIC_DOCS_SITE_VARIANT: variant });
    for (const host of hosts) {
      for (const [keyOwner, key] of keys) {
        casesChecked += 1;
        const response = middleware(makeRequest(`https://${host}/${key}.txt`, host));
        const shouldServe =
          (variant === 'cn' && host === 'doc.fastgpt.cn' && keyOwner === 'cn') ||
          (variant === 'io' && host === 'doc.fastgpt.io' && keyOwner === 'io');
        assert.equal(
          response.status,
          shouldServe ? 200 : 404,
          `variant=${variant} host=${host} keyOwner=${keyOwner}`
        );
        if (shouldServe) {
          assert.equal(await response.text(), key);
          assert.match(response.headers.get('content-type') || '', /text\/plain/);
        }
      }
    }
  }
  assert.equal(casesChecked, 36);
});

test('parseSitemapXml rejects HTML maintenance pages, empty urlsets, sitemapindex, truncated XML, cross-host URLs, and invalid dates', () => {
  assert.throws(
    () =>
      parseSitemapXml(
        '<!DOCTYPE html><html><body>Maintenance</body></html>',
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
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /mismatched <url> tags/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        buildUrlsetXml([
          { loc: 'https://doc.fastgpt.io/guide/getting-started', lastmod: '2026-12-10' }
        ]),
        'https://doc.fastgpt.cn'
      ),
    /cross-host/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        buildUrlsetXml([
          { loc: 'https://doc.fastgpt.cn/guide/getting-started', lastmod: 'not-a-date' }
        ]),
        'https://doc.fastgpt.cn'
      ),
    /Invalid sitemap <lastmod>/
  );
});

test('end-to-end snapshot -> before/after files -> diff -> IndexNow & Baidu (including 101 URLs without truncation)', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-docs-e2e-'));
  try {
    const beforeFile = path.join(tempDir, 'before.json');
    const afterFile = path.join(tempDir, 'after.json');
    const badSnapFile = path.join(tempDir, 'bad.json');

    // 1. HTML 200 response must fail snapshot and NOT write snapshot file
    await assert.rejects(
      indexNowMain(['--snapshot', '--variant', 'cn', '--out', badSnapFile], {
        fetchImpl: async () => new Response('<html>Maintenance</html>', { status: 200 }),
        retryDelayMs: 0,
        stamp: 1
      }),
      /missing complete <urlset>/
    );
    assert.equal(fs.existsSync(badSnapFile), false);

    // 2. Real --snapshot before (with GET retry on 503) and --snapshot after with 101 new URLs + 1 modified + 1 removed
    const beforeXml = buildUrlsetXml([
      { loc: 'https://doc.fastgpt.cn/guide/getting-started', lastmod: '2026-12-01T00:00:00.000Z' },
      { loc: 'https://doc.fastgpt.cn/guide/removed', lastmod: '2026-11-01T00:00:00.000Z' }
    ]);
    const newEntries = Array.from({ length: 101 }, (_, idx) => ({
      loc: `https://doc.fastgpt.cn/guide/page-${idx + 1}`,
      lastmod: '2026-12-11T00:00:00.000Z'
    }));
    const afterXml = buildUrlsetXml([
      { loc: 'https://doc.fastgpt.cn/guide/getting-started', lastmod: '2026-12-11T00:00:00.000Z' },
      ...newEntries
    ]);

    let beforeAttempts = 0;
    const beforeRequests = [];
    assert.equal(
      await indexNowMain(['--snapshot', '--variant', 'cn', '--out', beforeFile], {
        fetchImpl: async (url) => {
          beforeAttempts += 1;
          beforeRequests.push(url);
          if (beforeAttempts === 1) return new Response('unavailable', { status: 503 });
          return new Response(beforeXml, { status: 200 });
        },
        retryDelayMs: 0,
        stamp: 101
      }),
      0
    );
    assert.equal(beforeAttempts, 2);
    assert.equal(beforeRequests[0], 'https://doc.fastgpt.cn/sitemap.xml?v=101');
    assert.equal(Object.keys(readSnapshotFile(beforeFile, 'doc.fastgpt.cn')).length, 2);

    assert.equal(
      await indexNowMain(['--snapshot', '--variant', 'cn', '--out', afterFile], {
        fetchImpl: async () => new Response(afterXml, { status: 200 }),
        retryDelayMs: 0,
        stamp: 102
      }),
      0
    );

    const diff = diffSitemaps(
      readSnapshotFile(beforeFile, 'doc.fastgpt.cn'),
      readSnapshotFile(afterFile, 'doc.fastgpt.cn')
    );
    assert.equal(diff.added.length, 101);
    assert.deepEqual(diff.modified, ['https://doc.fastgpt.cn/guide/getting-started']);
    assert.deepEqual(diff.removed, ['https://doc.fastgpt.cn/guide/removed']);

    // 3. IndexNow submits added + modified + removed (103 URLs)
    const indexNowPayloads = [];
    assert.equal(
      await indexNowMain(
        ['--diff', '--variant', 'cn', '--before', beforeFile, '--after', afterFile],
        {
          fetchImpl: async (url, init) => {
            indexNowPayloads.push({ url, body: JSON.parse(init.body) });
            return new Response('', { status: 202 });
          }
        }
      ),
      0
    );
    assert.equal(indexNowPayloads.length, 1);
    assert.equal(indexNowPayloads[0].url, INDEXNOW_ENDPOINT);
    assert.equal(
      indexNowPayloads[0].body.keyLocation,
      `https://doc.fastgpt.cn/${DOCS_INDEXNOW_KEYS.cn}.txt`
    );
    assert.equal(indexNowPayloads[0].body.urlList.length, 103);
    assert.ok(indexNowPayloads[0].body.urlList.includes('https://doc.fastgpt.cn/guide/removed'));

    // 4. Baidu submits ALL 102 added + modified URLs (no 100-URL truncation, omits removed)
    const baiduPayloads = [];
    assert.equal(
      await baiduMain(['--diff', '--before', beforeFile, '--after', afterFile], {
        env: { BAIDU_PUSH_TOKEN: 'docs-secret-token' },
        fetchImpl: async (url, init) => {
          const lines = init.body.trim().split('\n');
          baiduPayloads.push({ url, lines });
          return new Response(JSON.stringify({ remain: 500, success: lines.length }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      }),
      0
    );
    assert.equal(baiduPayloads.length, 1);
    assert.equal(
      baiduPayloads[0].url,
      `${BAIDU_PUSH_ENDPOINT}?site=${encodeURIComponent('https://doc.fastgpt.cn')}&token=docs-secret-token`
    );
    assert.equal(baiduPayloads[0].lines.length, 102);
    assert.ok(!baiduPayloads[0].lines.includes('https://doc.fastgpt.cn/guide/removed'));

    // 5. Missing --after in --diff is rejected explicitly
    await assert.rejects(
      indexNowMain(['--diff', '--variant', 'cn', '--before', beforeFile]),
      /--after/
    );
    await assert.rejects(
      baiduMain(['--diff', '--before', beforeFile], {
        env: { BAIDU_PUSH_TOKEN: 'docs-secret-token' }
      }),
      /--after/
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Baidu and IndexNow enforce strict acceptance, single-shot POST, token redaction, skip, dry-run, and manual replay', async () => {
  const testUrls = [
    'https://doc.fastgpt.cn/self-host/deploy/docker',
    'https://doc.fastgpt.cn/guide/getting-started'
  ];

  // Unset token and dry-run make no network requests
  let calls = 0;
  const countingFetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  assert.equal(
    await baiduMain(['--submit', '--urls', testUrls[0]], { env: {}, fetchImpl: countingFetch }),
    0
  );
  assert.equal(
    await baiduMain(['--submit', '--urls', testUrls[0], '--dry-run'], {
      env: {},
      fetchImpl: countingFetch
    }),
    0
  );
  assert.equal(
    await indexNowMain(
      [
        '--submit',
        '--variant',
        'io',
        '--urls',
        'https://doc.fastgpt.io/guide/getting-started',
        '--dry-run'
      ],
      {
        fetchImpl: countingFetch
      }
    ),
    0
  );
  assert.equal(calls, 0);

  // Removed flags are rejected
  for (const removedFlag of [
    ['--submit', '--variant', 'cn', '--urls', testUrls[0]],
    ['--submit', '--token', 'abc', '--urls', testUrls[0]],
    ['--submit', '--require-token', '--urls', testUrls[0]],
    ['--submit', '--max-urls', '100', '--urls', testUrls[0]]
  ]) {
    await assert.rejects(baiduMain(removedFlag, { env: {} }), /Unknown option/);
  }

  // Strict Baidu response validation: non-JSON, empty object, missing remain/success, error field, invalid types, partial acceptance
  const invalidResponses = [
    '<html>oops</html>',
    '{}',
    JSON.stringify({ remain: 10 }),
    JSON.stringify({ success: 2 }),
    JSON.stringify({ error: 401, message: 'bad secret-tok' }),
    JSON.stringify({ success: -1, remain: 10 }),
    JSON.stringify({ success: 1.5, remain: 10 }),
    JSON.stringify({ success: '2', remain: 10 }),
    JSON.stringify({ success: 3, remain: 10 }),
    JSON.stringify({ success: 0, remain: 0 }),
    JSON.stringify({ success: 1, remain: 49, not_valid: [testUrls[1]] }),
    JSON.stringify({ success: 2, remain: 49, not_same_site: ['https://other.test/a'] })
  ];
  for (const body of invalidResponses) {
    let attempts = 0;
    await assert.rejects(
      postBaiduPush({
        site: 'https://doc.fastgpt.cn',
        token: 'secret-tok',
        urls: testUrls,
        fetchImpl: async () => {
          attempts += 1;
          return new Response(body, { status: 200 });
        }
      }),
      (err) => {
        assert.ok(!err.message.includes('secret-tok'), `Token leaked in error: ${err.message}`);
        return true;
      }
    );
    assert.equal(attempts, 1, 'POST must not blindly retry');
  }

  // HTTP 500 on POST does not retry blindly and redacts token
  let post500Attempts = 0;
  await assert.rejects(
    postBaiduPush({
      site: 'https://doc.fastgpt.cn',
      token: 'secret-tok',
      urls: [testUrls[0]],
      fetchImpl: async () => {
        post500Attempts += 1;
        return new Response('server error secret-tok', { status: 500 });
      }
    }),
    (err) => !err.message.includes('secret-tok') && /HTTP 500/.test(err.message)
  );
  assert.equal(post500Attempts, 1);

  let indexNow500Attempts = 0;
  await assert.rejects(
    postIndexNow({
      host: 'doc.fastgpt.io',
      key: DOCS_INDEXNOW_KEYS.io,
      keyLocation: `https://doc.fastgpt.io/${DOCS_INDEXNOW_KEYS.io}.txt`,
      urls: ['https://doc.fastgpt.io/guide/getting-started'],
      fetchImpl: async () => {
        indexNow500Attempts += 1;
        return new Response('unavailable', { status: 503 });
      }
    }),
    /IndexNow HTTP 503/
  );
  assert.equal(indexNow500Attempts, 1);

  // Manual --submit --urls works for operator replay
  const manual = [];
  assert.equal(
    await baiduMain(['--submit', '--urls', testUrls[0]], {
      env: { BAIDU_PUSH_TOKEN: 'live-tok' },
      fetchImpl: async (_url, init) => {
        manual.push(init.body.trim().split('\n'));
        return new Response(JSON.stringify({ remain: 48, success: 1 }), { status: 200 });
      }
    }),
    0
  );
  assert.deepEqual(manual, [[testUrls[0]]]);
  assert.equal(
    redactToken('http://data.zz.baidu.com/urls?site=x&token=abc', 'abc'),
    'http://data.zz.baidu.com/urls?site=x&token=<redacted>'
  );
});

test('build-docs workflow refreshes git doc timestamps before build and waits for rollout before push', () => {
  const workflow = fs.readFileSync(
    path.join(REPO_ROOT, '.github/workflows/build-docs.yml'),
    'utf8'
  );
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /run:\s*node document\/script\/initDocTime\.js/);
  assert.ok(
    workflow.indexOf('node document/script/initDocTime.js') <
      workflow.indexOf('Rewrite image paths'),
    'initDocTime.js must run before Rewrite image paths mutates MDX files'
  );
  assert.match(workflow, /id:\s*docs_snapshot_before/);
  assert.match(workflow, /id:\s*docs_rollout/);
  assert.match(
    workflow,
    /kubectl rollout status deployment\/\$\{\{ matrix\.domain_config\.deployment \}\} --timeout=300s/
  );
  assert.match(workflow, /id:\s*docs_snapshot_after/);
  assert.match(workflow, /node document\/script\/submit-indexnow\.mjs --diff/);
  assert.match(workflow, /BAIDU_PUSH_TOKEN:\s*\$\{\{ secrets\.DOC_BAIDU_PUSH_TOKEN \}\}/);
  assert.match(workflow, /node document\/script\/submit-baidu\.mjs --diff --before/);
  assert.doesNotMatch(workflow, /submit-baidu\.mjs[^\n]*--variant/);
});
