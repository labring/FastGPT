import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), search: vi.fn() }));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/auth/common', async (original) => ({
  ...(await original<object>()),
  parseHeaderCert: mocks.auth
}));
vi.mock('@/service/core/dataset/search', () => ({ searchDatasetForApi: mocks.search }));
import { handler } from '@/pages/api/core/dataset/search';

const id = '507f1f77bcf86cd799439011';
const request = (body: unknown) =>
  ({ body, headers: { authorization: 'Bearer test-key' } }) as ApiRequestProps;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ teamId: id, tmbId: id, apikey: 'test-key', isRoot: false });
  mocks.search.mockResolvedValue({
    list: [],
    meta: {
      durationMs: 10,
      searchMode: 'embedding',
      maxTokens: 5000,
      similarity: 0,
      usingSimilarityFilter: true,
      usingReRank: false
    }
  });
});

describe('structured knowledge search HTTP boundary', () => {
  it('supplies normalized defaults and server-authenticated identity to the application service', async () => {
    const result = await handler(
      request({ scope: { datasetIds: [id] }, query: { text: 'question' } })
    );
    expect(mocks.auth).toHaveBeenCalledWith(
      expect.objectContaining({ authApiKey: true, authToken: true })
    );
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith({
      params: {
        scope: { datasetIds: [id] },
        query: { text: 'question', imageKeys: [] },
        retrieval: { mode: 'embedding', embeddingWeight: 0.5 },
        queryExtension: { enabled: false },
        result: { topk: 20, similarity: 0 }
      },
      auth: expect.objectContaining({ teamId: id, apikey: 'test-key' }),
      usageAppName: 'account_usage:dataset_search'
    });
    expect(mocks.search.mock.calls[0][0].params.rerank).toBeUndefined();
    expect(result.list).toEqual([]);
    expect(result.meta).toEqual({
      durationMs: 10,
      usingSimilarityFilter: true,
      usingReRank: false
    });
  });

  it('passes explicit rerank: { enabled: false } through to the application service', async () => {
    await handler(
      request({
        scope: { datasetIds: [id] },
        query: { text: 'question' },
        rerank: { enabled: false }
      })
    );
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        params: expect.objectContaining({
          rerank: { enabled: false }
        })
      })
    );
  });

  it('maps the search test billing scene without passing it into retrieval parameters', async () => {
    await handler(
      request({
        scope: { datasetIds: [id] },
        query: { text: 'question' },
        usageScene: 'searchTest'
      })
    );
    expect(mocks.search).toHaveBeenCalledWith(
      expect.objectContaining({
        usageAppName: 'account_usage:search_test'
      })
    );
    expect(mocks.search.mock.calls[0][0].params).not.toHaveProperty('usageScene');
  });

  it.each([
    { topk: 1 },
    { topk: 100, maxTokens: 1 },
    { maxTokens: 25000 },
    { topk: 20, maxTokens: 0 },
    { topk: 20, maxTokens: 'ignored' }
  ])('passes only the effective budget to the shared search service: %j', async (budget) => {
    await handler(request({ scope: { datasetIds: [id] }, query: { text: 'q' }, result: budget }));
    const effectiveBudget = 'topk' in budget ? { topk: budget.topk } : budget;
    expect(mocks.search.mock.calls[0][0].params.result).toEqual({
      ...effectiveBudget,
      similarity: 0
    });
  });

  it.each([{ imageKeys: undefined }, { imageKeys: ['temp/team/search-image.png'] }])(
    'accepts 10000 query characters after trimming, with images: %j',
    async ({ imageKeys }) => {
      const text = 'q'.repeat(10000);
      await handler(
        request({ scope: { datasetIds: [id] }, query: { text: `  ${text}  `, imageKeys } })
      );
      expect(mocks.search.mock.calls[0][0].params.query.text).toBe(text);
    }
  );

  it.each([
    null,
    [],
    ...[null, [], 'invalid'].map((result) => ({
      scope: { datasetIds: [id] },
      query: { text: 'q' },
      result
    })),
    { scope: { datasetIds: [] }, query: { text: 'q' } },
    { scope: { datasetIds: [id] }, query: { text: ' ' } },
    ...[undefined, ['temp/team/search-image.png']].map((imageKeys) => ({
      scope: { datasetIds: [id] },
      query: { text: 'q\0a', imageKeys }
    })),
    ...[undefined, ['temp/team/search-image.png']].map((imageKeys) => ({
      scope: { datasetIds: [id] },
      query: { text: 'q'.repeat(10001), imageKeys }
    })),
    { scope: { datasetIds: [id] }, query: { text: 'q' }, usageScene: 'custom-name' },
    {
      scope: { datasetIds: [id] },
      query: { text: 'q' },
      rerank: { enabled: false, modelId: 'unexpected' }
    },
    { scope: { datasetIds: [id] }, query: { text: 'q' }, result: { maxTokens: 0 } },
    { scope: { datasetIds: [id] }, query: { text: 'q' }, result: { maxTokens: 0.5 } },
    {
      scope: { datasetIds: [id] },
      query: { text: 'q' },
      result: { topk: 20, maxTokens: 5000, unknownField: true }
    },
    ...[0, 101, 1.5, '10'].map((topk) => ({
      scope: { datasetIds: [id] },
      query: { text: 'q' },
      result: { topk, maxTokens: 5000 }
    })),
    { scope: { datasetIds: [id] }, query: { text: 'q' }, retrieval: { embeddingWeight: 1.1 } },
    { scope: { datasetIds: [id] }, query: { text: 'q' }, retrieval: { embeddingWeight: '0.5' } },
    { scope: { datasetIds: [id] }, query: { text: 'q' }, rerank: { enabled: 'false' } },
    { scope: { datasetIds: [id], filter: { tags: {} } }, query: { text: 'q' } },
    {
      scope: {
        datasetIds: [id],
        filter: { createTime: { gte: '2026-02-01T00:00:00Z', lte: '2026-01-01T00:00:00Z' } }
      },
      query: { text: 'q' }
    }
  ])('rejects invalid or forged request configuration', async (body) => {
    await expect(handler(request(body))).rejects.toBeInstanceOf(ApiRequestInputParseError);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('strips unknown top-level, query, retrieval, and tag condition fields for forward-compatible rolling upgrades', async () => {
    for (const [query, expectedQuery] of [
      [
        { text: 'q', newField: true },
        { text: 'q', imageKeys: [] }
      ],
      [
        { imageKeys: ['temp/team/search-image.png'], newField: true },
        { text: '', imageKeys: ['temp/team/search-image.png'] }
      ],
      [
        { text: 'q', imageKeys: ['temp/team/search-image.png'], newField: true },
        { text: 'q', imageKeys: ['temp/team/search-image.png'] }
      ]
    ] as const) {
      mocks.search.mockClear();
      await handler(
        request({
          scope: {
            datasetIds: [id],
            filter: {
              tags: {
                and: [{ tag: 'department', op: '$eq', value: 'support', futureMeta: 'x' }]
              }
            }
          },
          query,
          retrieval: { mode: 'embedding', futureOption: true },
          actor: { isRoot: true }
        })
      );
      expect(mocks.search).toHaveBeenCalledTimes(1);
      const passedParams = mocks.search.mock.calls[0][0].params;
      expect(passedParams).not.toHaveProperty('actor');
      expect(passedParams.query).toEqual(expectedQuery);
      expect(passedParams.query).not.toHaveProperty('newField');
      expect(passedParams.retrieval).toEqual({ mode: 'embedding', embeddingWeight: 0.5 });
      expect(passedParams.scope.filter?.tags?.and).toEqual([
        { tag: 'department', op: '$eq', value: 'support' }
      ]);
    }
  });

  it('does not search when API Key authentication fails', async () => {
    mocks.auth.mockRejectedValue(new Error('unauthorized'));
    await expect(
      handler(request({ scope: { datasetIds: [id] }, query: { text: 'q' } }))
    ).rejects.toThrow('unauthorized');
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('strips internal externalTargetFingerprint from public HTTP search response DTO (#16)', async () => {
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
      meta: {
        durationMs: 12,
        searchMode: 'embedding',
        similarity: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      }
    });

    const response = await handler(request({ scope: { datasetIds: [id] }, query: { text: 'q' } }));
    expect(response.list).toHaveLength(1);
    expect(response.list[0]).not.toHaveProperty('externalTargetFingerprint');
  });
});
