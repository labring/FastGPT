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
