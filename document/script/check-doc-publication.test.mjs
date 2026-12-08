import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { checkDocumentPublication, checkPublishedRobots } from './check-doc-publication.mjs';

for (const status of [404, 200]) {
  test(`an unrelated service returning ${status} cannot pass draft verification`, async (context) => {
    const server = createServer((_request, response) => {
      response.writeHead(status, { 'Content-Type': 'text/html' });
      response.end('<html><main>Unrelated service</main></html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => { server.closeAllConnections(); server.close(); });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(checkDocumentPublication({ baseUrl }), /公开介绍页/);
  });
}

const productionPolicy = 'User-agent: *\nAllow: /\nDisallow: /api/\n';
const normalCacheControl = 'public, max-age=14400, s-maxage=3600, must-revalidate';
const cases = [
  { name: 'accepts the intended crawler policy on a regular cache HIT', body: productionPolicy, cacheControl: normalCacheControl },
  {
    name: 'accepts exactly 512 KiB',
    body: productionPolicy + '#' + 'x'.repeat(512 * 1024 - Buffer.byteLength(productionPolicy) - 1),
    cacheControl: normalCacheControl
  },
  ...[
    ['LF', '\n', '\n'],
    ['CRLF', '\r\n', '\r\n'],
    ['CR', '\r', '\r'],
    ['mixed line endings', '\n', '\r']
  ].map(([name, policyEol, blockEol]) => ({
    name: `rejects a stale Bingbot block with ${name}`,
    body: productionPolicy.replaceAll('\n', policyEol) +
      ['User-agent: bingbot', 'Disallow: / # cached', ''].join(blockEol),
    cacheControl: normalCacheControl,
    error: /仍有全站禁止抓取规则/
  })),
  { name: 'rejects an excessive TTL even with a current crawler policy', body: productionPolicy, cacheControl: 's-maxage=31536000', error: /共享缓存有效期/ }
];

for (const { name, body, cacheControl, error } of cases) {
  test(`production robots check ${name}`, async (context) => {
    const urls = [];
    const server = createServer((request, response) => {
      urls.push(request.url);
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': cacheControl,
        'CF-Cache-Status': 'HIT',
        Age: '30'
      });
      response.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => { server.closeAllConnections(); server.close(); });
    const check = checkPublishedRobots(`http://127.0.0.1:${server.address().port}/?ignored=1`);
    if (error) {
      await assert.rejects(check, error);
    } else {
      const result = await check;
      assert.equal(result.cacheStatus, 'HIT');
      assert.equal(result.cacheControl, normalCacheControl);
    }
    assert.deepEqual(urls, ['/robots.txt']);
  });
}

for (const { status, contentType, body, error } of [
  { status: 302, contentType: 'text/plain', body: 'Moved', error: { actual: 302 } },
  { status: 503, contentType: 'text/plain', body: 'Unavailable', error: { actual: 503 } },
  { status: 200, contentType: 'text/html', body: '<html>', error: { actual: 'text/html' } },
  { status: 200, contentType: 'text/plain', body: '# ' + '字'.repeat(180_000), error: /超过 512 KiB/ }
]) {
  test(`robots check cancels the unfinished ${status} ${contentType} response `, { timeout: 5000 }, async (context) => {
    let onClose;
    const closed = new Promise((resolve) => { onClose = resolve; });
    const server = createServer((_request, response) => {
      response.on('close', () => onClose(response.writableEnded));
      response.writeHead(status, { 'Content-Type': contentType });
      // 不发送 Content-Length，也不结束正文，应由客户端主动取消。
      response.write(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => { server.closeAllConnections(); server.close(); });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(checkPublishedRobots(baseUrl), error);
    assert.equal(await closed, false);
  });
}
