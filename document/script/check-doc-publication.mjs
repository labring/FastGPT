import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import matter from 'gray-matter';
import docsLocale from '../lib/docs-locale.js';

const { resolveDocsSiteVariant } = docsLocale;
// RFC 9309 §2.5 要求爬虫至少能解析 500 KiB；验收最多读取 512 KiB。
const MAX_ROBOTS_BYTES = 512 * 1024;

/** Fetch the production URL as crawlers do, without bypassing the existing cache key. */
export async function checkPublishedRobots(baseUrl) {
  const url = new URL('/robots.txt', baseUrl);
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15000)
  });
  const cacheControl = response.headers.get('cache-control') ?? '';
  const cacheStatus = response.headers.get('cf-cache-status');
  const age = response.headers.get('age');
  const detail = `${url} (CF-Cache-Status: ${cacheStatus ?? '-'}, Age: ${age ?? '-'})`;
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  try {
    const contentType = response.headers.get('content-type') ?? '';
    assert.equal(response.status, 200, `非预期 HTTP 状态 ${response.status}: ${detail}`);
    assert.match(contentType, /^text\/plain(?:;|$)/i, `非预期 Content-Type ${contentType || '-'}: ${detail}`);
    assert.ok(reader, `爬虫规则响应缺少正文: ${detail}`);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 按实际解压后的字节数限流，不依赖 Content-Length 或字符数。
      bytes += value.byteLength;
      assert.ok(bytes <= MAX_ROBOTS_BYTES, `爬虫规则响应超过 512 KiB: ${detail}`);
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    if (reader) {
      // 在状态、类型、超限或读取失败时释放连接，不覆盖原始错误。
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  const directives = body
    .split(/\r\n|\r|\n/) // RFC 9309 §2.2：CR、LF 和 CRLF 都是有效换行。
    .map((line) => line.split('#', 1)[0].trim());
  assert.ok(directives.some((line) => /^user-agent\s*:\s*\*$/i.test(line)), `缺少默认爬虫规则: ${detail}`);
  assert.ok(!directives.some((line) => /^disallow\s*:\s*\/\*?$/i.test(line)), `仍有全站禁止抓取规则: ${detail}`);

  const sharedTtl = cacheControl.match(/(?:^|,)\s*s-maxage\s*=\s*"?([0-9]+)"?\s*(?=,|$)/i);
  assert.ok(sharedTtl && Number(sharedTtl[1]) <= 3600, `共享缓存有效期未限制在 1 小时内: ${detail} (${cacheControl})`);
  return { route: url.pathname, status: response.status, label: '公开爬虫规则', cacheStatus, age, cacheControl };
}

/**
 * 对真实文档服务检查公开页、草稿与发现入口。
 * 先验证公开介绍页和搜索正对照，避免未部署文档站时把统一 404 误判为草稿通过。
 */
export async function checkDocumentPublication({ baseUrl, siteVariant }) {
  const base = baseUrl.replace(/\/$/, '');
  const hostname = new URL(base).hostname.toLowerCase();
  const resolvedVariant = (() => {
    if (siteVariant !== undefined) {
      return resolveDocsSiteVariant({ siteVariant });
    }
    if (hostname === 'doc.fastgpt.cn') {
      return 'cn';
    }
    if (hostname === 'doc.fastgpt.io') {
      return 'io';
    }
    return resolveDocsSiteVariant();
  })();
  const isPreview = resolvedVariant === 'preview';
  const locales = (() => {
    if (resolvedVariant === 'cn') return ['zh-CN'];
    if (resolvedVariant === 'io') return ['en'];
    return ['zh-CN', 'en'];
  })();
  const toRoute = (locale, routePath) => (isPreview ? `/${locale}${routePath}` : routePath);

  const checks = isPreview ? [] : [await checkPublishedRobots(base)];
  const targets = [];
  const request = async (route, { status, label, localeCookie }) => {
    const response = await fetch(base + route, {
      signal: AbortSignal.timeout(60000),
      redirect: 'manual',
      ...(localeCookie ? { headers: { Cookie: `FD_LOCALE=${localeCookie}` } } : {})
    });
    assert.equal(response.status, status, `${label}: ${route}`);
    const body = await response.text();
    checks.push({ route, status: response.status, label, bytes: Buffer.byteLength(body), ...(localeCookie ? { localeCookie } : {}) });
    return body;
  };

  for (const locale of locales) {
    const suffix = locale === 'en' ? '.en' : '';
    const frontmatter = async (name) => matter(await readFile(new URL(`../content/openapi/${name}${suffix}.mdx`, import.meta.url), 'utf8')).data;
    const intro = await frontmatter('intro');
    const target = await frontmatter('best-practices/app-integration');
    const introRoute = toRoute(locale, '/openapi/intro');
    const targetRoute = toRoute(locale, '/openapi/best-practices/app-integration');
    const draft = target.draft === true;
    targets.push({ route: targetRoute, draft });

    const navigation = await request(introRoute, { status: 200, label: '公开介绍页' });
    assert.ok(navigation.includes('<main') && navigation.includes(intro.title), `公开介绍页正文缺失: ${introRoute}`);
    assert.equal(navigation.includes(targetRoute), !draft, `导航与发布状态不符: ${targetRoute}`);

    const page = await request(targetRoute, { status: draft ? 404 : 200, label: '教程发布状态' });
    if (!draft) assert.ok(page.includes(target.title), `已发布教程正文缺失: ${targetRoute}`);

    const toc = await request(toRoute(locale, '/toc'), { status: 200, label: '公开目录页' });
    assert.equal(toc.includes(targetRoute), !draft, `目录与发布状态不符: ${targetRoute}`);

    const search = async (query) => {
      const route = '/api/search?' + new URLSearchParams({ locale, query });
      const body = await request(route, { status: 200, label: '站内搜索' });
      const results = JSON.parse(body);
      assert.ok(Array.isArray(results), `搜索未返回结果数组: ${route}`);
      return body;
    };
    assert.ok((await search(intro.title)).includes(introRoute), `公开介绍页未进入搜索: ${introRoute}`);
    assert.equal((await search(target.title)).includes(targetRoute), !draft, `搜索与发布状态不符: ${targetRoute}`);

    const llmsRoute = isPreview ? `/${locale}/llms.txt` : '/llms.txt';
    const llms = await request(llmsRoute, { status: 200, label: 'LLM 文档导出' });
    assert.match(llms, /^# FastGPT/m);
    assert.ok(llms.includes('openapi/intro'), `LLM 导出缺少公开介绍页: ${locale}`);
    assert.equal(llms.includes('openapi/best-practices/app-integration'), !draft, `LLM 导出与发布状态不符: ${locale}`);
  }

  const sitemap = await request('/sitemap.xml', { status: 200, label: '站点地图' });
  assert.ok(sitemap.includes('<urlset'), '站点地图缺少根标签');
  if (!isPreview) {
    assert.ok(sitemap.includes('/openapi/intro'), '站点地图缺少公开介绍页');
  }
  const staticIndex = await request('/static.json', { status: 200, label: '静态搜索索引' });
  assert.ok(Array.isArray(JSON.parse(staticIndex)) && staticIndex.includes('/openapi/intro'), '静态索引缺少公开介绍页');
  for (const target of targets.filter((target) => target.draft)) {
    assert.ok(!sitemap.includes(target.route), `草稿进入站点地图: ${target.route}`);
    assert.ok(!staticIndex.includes(target.route), `草稿进入静态索引: ${target.route}`);
  }
  for (const localeCookie of ['zh-CN', 'en']) {
    const index = await request('/static.json', { status: 200, label: '静态索引不受语言 Cookie 重定向', localeCookie });
    assert.deepEqual(JSON.parse(index), JSON.parse(staticIndex));
  }
  return { baseUrl: base, checks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { 'base-url': { type: 'string' }, 'robots-only': { type: 'boolean' } }
  });
  const baseUrl = values['base-url'] ?? process.env.DOCS_BASE_URL ?? 'http://127.0.0.1:3005';
  const result = values['robots-only']
    ? await checkPublishedRobots(baseUrl)
    : await checkDocumentPublication({ baseUrl });
  console.log(JSON.stringify(result, null, 2));
}
