import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FullTextSearchProps } from '@fastgpt/service/common/vectorDB/type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { mockRecallFullText, datasetDataRepoOverrides, mockFindRecallItemsByVectorIds } = vi.hoisted(
  () => ({
    mockRecallFullText: vi.fn(),
    datasetDataRepoOverrides: {} as Partial<DatasetDataRepository>,
    mockFindRecallItemsByVectorIds: vi.fn()
  })
);

vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({
  recallFullTextFromVectorStore: mockRecallFullText
}));
vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

import {
  FULL_TEXT_OVER_FETCH_FACTOR,
  FULL_TEXT_OVER_FETCH_MAX,
  searchVectorFullTextDocs
} from '@fastgpt/service/core/dataset/fullText/store';

const props: FullTextSearchProps = {
  teamId: 'team1',
  datasetIds: ['ds1'],
  query: '全文检索',
  limit: 3,
  forbidCollectionIdList: ['col2'],
  filterCollectionIdList: ['col1', 'col2']
};

beforeEach(() => {
  mockRecallFullText.mockReset().mockResolvedValue({ results: [] });
  mockFindRecallItemsByVectorIds.mockReset().mockResolvedValue([]);
  datasetDataRepoOverrides.findRecallItemsByVectorIds = mockFindRecallItemsByVectorIds;
});

afterEach(() => {
  resetDalRepoOverrides(datasetDataRepoOverrides);
});

describe('searchVectorFullTextDocs', () => {
  it('maps active vector hits in one primary query, skips orphans and enforces collection scope', async () => {
    mockRecallFullText.mockResolvedValue({
      results: [
        { id: 'v1', collectionId: 'col1', score: 0.9 },
        { id: 'v_orphan', collectionId: 'col1', score: 0.85 },
        { id: 'v_forbidden', collectionId: 'col2', score: 0.8 },
        { id: 'v2', collectionId: 'col1', score: 0.7 }
      ]
    });
    mockFindRecallItemsByVectorIds.mockResolvedValue([
      { _id: 'data1', collectionId: 'col1', q: 'q1', indexes: [{ dataId: 'v1' }] },
      { _id: 'data2', collectionId: 'col1', q: 'q2', indexes: [{ dataId: 'v2' }] }
    ]);

    const hits = await searchVectorFullTextDocs(props);
    expect(mockFindRecallItemsByVectorIds).toHaveBeenCalledWith({
      teamId: 'team1',
      datasetIds: ['ds1'],
      collectionIds: ['col1'],
      vectorIds: ['v1', 'v_orphan', 'v2'],
      useReadReplica: false
    });
    expect(hits.map((h) => ({ dataId: h.dataId, q: h.data.q, score: h.score }))).toEqual([
      { dataId: 'data1', q: 'q1', score: 0.9 },
      { dataId: 'data2', q: 'q2', score: 0.7 }
    ]);
  });

  it('over-fetches and doubles candidate budget up to max when dedup under-fills limit', async () => {
    const firstBudget = props.limit * FULL_TEXT_OVER_FETCH_FACTOR;
    mockRecallFullText
      .mockResolvedValueOnce({
        results: Array.from({ length: firstBudget }, (_, i) => ({
          id: String(i + 1),
          collectionId: 'col1',
          score: 0.9 - i * 0.01
        }))
      })
      .mockResolvedValueOnce({
        results: [
          ...Array.from({ length: firstBudget }, (_, i) => ({
            id: String(i + 1),
            collectionId: 'col1',
            score: 0.9 - i * 0.01
          })),
          { id: '101', collectionId: 'col1', score: 0.5 },
          { id: '102', collectionId: 'col1', score: 0.4 }
        ]
      });
    mockFindRecallItemsByVectorIds.mockResolvedValue([
      {
        _id: 'dataA',
        collectionId: 'col1',
        indexes: Array.from({ length: firstBudget }, (_, i) => ({ dataId: String(i + 1) }))
      },
      { _id: 'dataB', collectionId: 'col1', indexes: [{ dataId: '101' }] },
      { _id: 'dataC', collectionId: 'col1', indexes: [{ dataId: '102' }] }
    ]);

    const items = await searchVectorFullTextDocs(props);
    expect(mockFindRecallItemsByVectorIds).toHaveBeenCalledWith({
      teamId: 'team1',
      datasetIds: ['ds1'],
      collectionIds: ['col1'],
      vectorIds: expect.any(Array),
      useReadReplica: false
    });
    expect(mockRecallFullText).toHaveBeenCalledTimes(2);
    expect(mockRecallFullText.mock.calls[0][0].limit).toBe(firstBudget);
    expect(mockRecallFullText.mock.calls[1][0].limit).toBe(
      Math.min(FULL_TEXT_OVER_FETCH_MAX, firstBudget * 2)
    );
    expect(
      items.map(({ dataId, collectionId, score }) => ({ dataId, collectionId, score }))
    ).toEqual([
      { dataId: 'dataA', collectionId: 'col1', score: 0.9 },
      { dataId: 'dataB', collectionId: 'col1', score: 0.5 },
      { dataId: 'dataC', collectionId: 'col1', score: 0.4 }
    ]);
  });

  it('re-ranks from scratch on widened budget so higher-scoring widened hits displace initial round chunks', async () => {
    const top2Props = { ...props, limit: 2 };
    // 首轮预算 4 条全部命中块 A（模拟 PG Stage 1 AND），扩候到 8 条后引擎放宽并重排，B/C 排在 A 前面。
    mockRecallFullText
      .mockResolvedValueOnce({
        results: [
          { id: 'a1', collectionId: 'col1', score: 10.82 },
          { id: 'a2', collectionId: 'col1', score: 10.82 },
          { id: 'a3', collectionId: 'col1', score: 10.82 },
          { id: 'a4', collectionId: 'col1', score: 10.82 }
        ]
      })
      .mockResolvedValueOnce({
        results: [
          { id: 'b1', collectionId: 'col1', score: 20.53 },
          { id: 'c1', collectionId: 'col1', score: 20.53 },
          { id: 'a1', collectionId: 'col1', score: 10.82 },
          { id: 'a2', collectionId: 'col1', score: 10.82 },
          { id: 'a3', collectionId: 'col1', score: 10.82 },
          { id: 'a4', collectionId: 'col1', score: 10.82 }
        ]
      });
    mockFindRecallItemsByVectorIds.mockResolvedValueOnce([
      {
        _id: 'dataA',
        collectionId: 'col1',
        indexes: [{ dataId: 'a1' }, { dataId: 'a2' }, { dataId: 'a3' }, { dataId: 'a4' }]
      }
    ]);
    mockFindRecallItemsByVectorIds.mockResolvedValueOnce([
      { _id: 'dataB', collectionId: 'col1', indexes: [{ dataId: 'b1' }] },
      { _id: 'dataC', collectionId: 'col1', indexes: [{ dataId: 'c1' }] },
      {
        _id: 'dataA',
        collectionId: 'col1',
        indexes: [{ dataId: 'a1' }, { dataId: 'a2' }, { dataId: 'a3' }, { dataId: 'a4' }]
      }
    ]);

    const items = await searchVectorFullTextDocs(top2Props);
    expect(mockRecallFullText).toHaveBeenCalledTimes(2);
    expect(items.map(({ dataId, score }) => ({ dataId, score }))).toEqual([
      { dataId: 'dataB', score: 20.53 },
      { dataId: 'dataC', score: 20.53 }
    ]);
  });

  it('short-circuits empty query, limit, datasetIds or collapsed collection filter', async () => {
    for (const extra of [
      { query: ' ' },
      { limit: 0 },
      { datasetIds: [] },
      { filterCollectionIdList: ['col2'] }
    ]) {
      expect(await searchVectorFullTextDocs({ ...props, ...extra })).toEqual([]);
    }
    expect(mockRecallFullText).not.toHaveBeenCalled();
  });

  it('normalizes uppercase 24-hex collection filter and forbid lists across recall and NFR-8 guard', async () => {
    const teamId = '6b23a389681a1ecb8ac18a01';
    const datasetId = '6b23a389681a1ecb8ac18a02';
    const allowedColId = '6b23a389681a1ecb8ac18a11';
    const forbiddenColId = '6b23a389681a1ecb8ac18a12';

    mockRecallFullText.mockResolvedValueOnce({
      results: [
        { id: 'v-allow', collectionId: allowedColId, score: 0.9 },
        { id: 'v-forbid', collectionId: forbiddenColId, score: 0.8 }
      ]
    });
    mockFindRecallItemsByVectorIds.mockResolvedValueOnce([
      {
        _id: 'data-allow',
        collectionId: allowedColId,
        q: 'allowed text',
        indexes: [{ dataId: 'v-allow' }]
      }
    ]);

    const hits = await searchVectorFullTextDocs({
      teamId: teamId.toUpperCase(),
      datasetIds: [datasetId.toUpperCase()],
      query: 'hello',
      limit: 5,
      forbidCollectionIdList: [forbiddenColId.toUpperCase()],
      filterCollectionIdList: [allowedColId.toUpperCase(), forbiddenColId.toUpperCase()]
    });

    expect(mockRecallFullText).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetIds: [datasetId],
        forbidCollectionIdList: [forbiddenColId],
        filterCollectionIdList: [allowedColId, forbiddenColId]
      })
    );
    expect(mockFindRecallItemsByVectorIds).toHaveBeenCalledWith({
      teamId,
      datasetIds: [datasetId],
      collectionIds: [allowedColId],
      vectorIds: ['v-allow'],
      useReadReplica: false
    });
    expect(hits.map((item) => item.dataId)).toEqual(['data-allow']);
  });
});
