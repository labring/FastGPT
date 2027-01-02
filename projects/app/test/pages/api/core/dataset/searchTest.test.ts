import { createServer } from 'node:http';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { SQL_FULL_TEXT_MAX_BYTES } from '@fastgpt/global/core/dataset/fullText/constants';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), search: vi.fn() }));
vi.unmock('@fastgpt/service/common/logger');
vi.mock('@fastgpt/service/support/permission/auth/common', async (original) => ({
  ...(await original<object>()),
  parseHeaderCert: mocks.auth
}));
vi.mock('@/service/core/dataset/searchTest', () => ({ searchDatasetTestForApi: mocks.search }));
import * as searchTestModule from '@/pages/api/core/dataset/searchTest';

const { handler } = searchTestModule;

const id = '507f1f77bcf86cd799439011';
const auth = { teamId: id, tmbId: id, isRoot: false, apikey: 'test-key' };
const request = (body: unknown) =>
  ({ body, headers: { authorization: 'Bearer test-key' } }) as ApiRequestProps;

const postRawSearchTest = async (rawBody: string) => {
  let fixtureError: unknown;
  const server = createServer((req, res) => {
    void apiResolver(
      req,
      res,
      {},
      searchTestModule,
      { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '', dev: false },
      true
    ).catch((error: unknown) => {
      fixtureError = error;
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to bind');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/core/dataset/searchTest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-key'
      },
      body: rawBody
    });
    const text = await response.text();
    if (fixtureError) throw fixtureError;
    return { status: response.status, text };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(auth);
  mocks.search.mockResolvedValue({
    list: [],
    duration: '0.010s',
    limit: 5000,
    searchMode: 'embedding',
    usingReRank: false,
    similarity: 0
  });
});

describe('legacy searchTest HTTP boundary', () => {
  it('validates the legacy shape and delegates authenticated execution', async () => {
    const result = await handler(request({ datasetId: id, text: 'question' }));
    expect(mocks.auth).toHaveBeenCalledWith(
      expect.objectContaining({ authToken: true, authApiKey: true })
    );
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith({
      params: expect.objectContaining({ datasetId: id, text: 'question', queryImageUrls: [] }),
      auth,
      onRateLimit: expect.any(Function)
    });
    expect(result).toMatchObject({ list: [], limit: 5000, searchMode: 'embedding' });
  });

  it('retains rate limit response headers without putting policies in the HTTP handler', async () => {
    const setHeader = vi.fn();
    mocks.search.mockImplementationOnce(async ({ onRateLimit }) => {
      onRateLimit({ limit: 100, remaining: 99, resetAt: 123456 });
      return {
        list: [],
        duration: '0s',
        limit: 5000,
        searchMode: 'embedding',
        usingReRank: false,
        similarity: 0
      };
    });
    const res: Partial<Parameters<typeof handler>[1]> = { setHeader };
    await handler(request({ datasetId: id, text: 'q' }), res as Parameters<typeof handler>[1]);
    expect(setHeader.mock.calls).toEqual([
      ['X-RateLimit-Limit', 100],
      ['X-RateLimit-Remaining', 99],
      ['X-RateLimit-Reset', 123456]
    ]);
  });

  it('retains image-only input and strips retired request options', async () => {
    await handler(
      request({
        datasetId: id,
        queryImageUrls: ['temp/team/image.png'],
        datasetDeepSearch: true,
        datasetDeepSearchModelId: 'deleted-model'
      })
    );
    const params = mocks.search.mock.calls[0][0].params;
    expect(params.text).toBe('');
    expect(params.queryImageUrls).toEqual(['temp/team/image.png']);
    expect(params).not.toHaveProperty('datasetDeepSearch');
    expect(params).not.toHaveProperty('datasetDeepSearchModelId');
  });

  it.each([
    { datasetId: id },
    { datasetId: id, text: '   ' },
    { datasetId: id, text: 'hello\0world' },
    { datasetId: id, text: 'hello\0world', queryImageUrls: ['temp/team/image.png'] },
    { datasetId: id, text: 'a'.repeat(1024 * 1024 + 1) },
    { datasetId: 'invalid', text: 'q' },
    { datasetId: id, queryImageUrls: Array(11).fill('image') }
  ])('rejects invalid input before authentication and search', async (body) => {
    await expect(handler(request(body))).rejects.toBeInstanceOf(ApiRequestInputParseError);
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it('validates service output and strips private implementation fields including externalTargetFingerprint (#16)', async () => {
    mocks.search.mockResolvedValueOnce({
      list: [
        {
          id: 'ext-chunk-1',
          q: 'External snippet',
          a: '',
          datasetId: id,
          collectionId: `external:${id}:doc-1`,
          sourceName: 'Remote.md',
          chunkIndex: 0,
          score: [],
          updateTime: new Date(),
          externalTargetFingerprint: 'v1:must-never-leak',
          externalSource: {}
        }
      ],
      duration: '0s',
      limit: 5000,
      searchMode: 'embedding',
      usingReRank: false,
      similarity: 0,
      apikey: 'private'
    });
    const parsed = await handler(request({ datasetId: id, text: 'q' }));
    expect(parsed).not.toHaveProperty('apikey');
    expect(parsed.list).toHaveLength(1);
    expect(parsed.list[0]).not.toHaveProperty('externalTargetFingerprint');
    mocks.search.mockResolvedValueOnce({ list: 'invalid' });
    await expect(handler(request({ datasetId: id, text: 'q' }))).rejects.toThrow();
  });

  it('parses 1 MiB text JSON payload, rejects 1 MiB + 1 byte text with 400, and returns 413 beyond the 2 MiB body limit', async () => {
    const exactLimitText = 'a'.repeat(SQL_FULL_TEXT_MAX_BYTES);
    const exactLimitRawBody = JSON.stringify({
      datasetId: id,
      searchMode: 'fullTextRecall',
      text: exactLimitText
    });
    expect(Buffer.byteLength(exactLimitRawBody, 'utf8')).toBeGreaterThan(SQL_FULL_TEXT_MAX_BYTES);

    const okRes = await postRawSearchTest(exactLimitRawBody);
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.text)).toMatchObject({ code: 200, data: { list: [] } });
    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(mocks.search).toHaveBeenCalledTimes(1);
    expect(mocks.search.mock.calls[0][0].params.text).toBe(exactLimitText);

    vi.clearAllMocks();
    const overTextLimitRawBody = JSON.stringify({
      datasetId: id,
      searchMode: 'fullTextRecall',
      text: 'a'.repeat(SQL_FULL_TEXT_MAX_BYTES + 1)
    });
    const badRequestRes = await postRawSearchTest(overTextLimitRawBody);
    expect(badRequestRes.status).toBe(400);
    expect(JSON.parse(badRequestRes.text)).toMatchObject({ code: 400 });
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const overTransportLimitRawBody = JSON.stringify({
      datasetId: id,
      searchMode: 'fullTextRecall',
      text: 'a'.repeat(2 * 1024 * 1024)
    });
    const tooLargeRes = await postRawSearchTest(overTransportLimitRawBody);
    expect(tooLargeRes.status).toBe(413);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });
});
