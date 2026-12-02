import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FullTextSearchProps } from '@fastgpt/service/common/vectorDB/type';

const { mockRecallFullText, mockFind, mockRead, mockLean } = vi.hoisted(() => ({
  mockRecallFullText: vi.fn(),
  mockFind: vi.fn(),
  mockRead: vi.fn(),
  mockLean: vi.fn()
}));

vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({
  recallFullTextFromVectorStore: mockRecallFullText
}));
vi.mock('@fastgpt/service/core/dataset/data/schema', () => ({
  MongoDatasetData: { find: mockFind }
}));

import {
  FULL_TEXT_OVER_FETCH_FACTOR,
  FULL_TEXT_OVER_FETCH_MAX,
  searchVectorFullTextDocs
} from '@fastgpt/service/core/dataset/fullText/store';
import { datasetDataSelectField } from '@fastgpt/service/core/dataset/search/defaultRecall/constant';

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
  mockLean.mockReset().mockResolvedValue([]);
  mockRead.mockReset().mockReturnValue({ lean: mockLean });
  mockFind.mockReset().mockReturnValue({ read: mockRead });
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
    mockLean.mockResolvedValue([
      { _id: 'data1', collectionId: 'col1', q: 'q1', indexes: [{ dataId: 'v1' }] },
      { _id: 'data2', collectionId: 'col1', q: 'q2', indexes: [{ dataId: 'v2' }] }
    ]);

    const hits = await searchVectorFullTextDocs(props);
    expect(mockFind).toHaveBeenCalledWith(
      {
        teamId: 'team1',
        datasetId: { $in: ['ds1'] },
        collectionId: { $in: ['col1'] },
        'indexes.dataId': { $in: ['v1', 'v_orphan', 'v2'] }
      },
      datasetDataSelectField
    );
    expect(mockRead).toHaveBeenCalledWith('primary');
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
    mockLean.mockResolvedValue([
      {
        _id: 'dataA',
        collectionId: 'col1',
        indexes: Array.from({ length: firstBudget }, (_, i) => ({ dataId: String(i + 1) }))
      },
      { _id: 'dataB', collectionId: 'col1', indexes: [{ dataId: '101' }] },
      { _id: 'dataC', collectionId: 'col1', indexes: [{ dataId: '102' }] }
    ]);

    const items = await searchVectorFullTextDocs(props);
    expect(mockFind).toHaveBeenCalledWith(expect.any(Object), datasetDataSelectField);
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
    mockLean.mockResolvedValueOnce([
      {
        _id: 'dataA',
        collectionId: 'col1',
        indexes: [{ dataId: 'a1' }, { dataId: 'a2' }, { dataId: 'a3' }, { dataId: 'a4' }]
      }
    ]);
    mockLean.mockResolvedValueOnce([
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
});
