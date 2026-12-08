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
  { name: 'rejects a stale Bingbot block even when the endpoint is healthy', body: `User-agent: bingbot\nDisallow: / # cached\n\n${productionPolicy}`, cacheControl: 's-maxage=31536000', error: /仍有全站禁止抓取规则/ },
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
