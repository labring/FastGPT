import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getForbidCollectionIdListMock,
  filterCollectionByMetadataMock,
  embeddingRecallMock,
  fullTextRecallMock
} = vi.hoisted(() => ({
  getForbidCollectionIdListMock: vi.fn(),
  filterCollectionByMetadataMock: vi.fn(),
  embeddingRecallMock: vi.fn(),
  fullTextRecallMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/search/filter/collectionFilter', () => ({
  getForbidCollectionIdList: getForbidCollectionIdListMock,
  filterCollectionByMetadata: filterCollectionByMetadataMock
}));
vi.mock('@fastgpt/service/core/dataset/search/defaultRecall/embeddingRecall', () => ({
  embeddingRecall: embeddingRecallMock
}));
vi.mock('@fastgpt/service/core/dataset/search/defaultRecall/fullTextRecall', () => ({
  fullTextRecall: fullTextRecallMock
}));

import { multiQueryRecall } from '@fastgpt/service/core/dataset/search/defaultRecall/multiQueryRecall';

const baseParams = {
  metadataFilterEnabled: true,
  teamId: 'team',
  datasetIds: ['dataset'],
  model: { model: 'embedding' } as any,
  imageQueries: [],
  collectionFilterMatch: '{}',
  embeddingLimit: 10,
  fullTextLimit: 10,
  textQueries: ['query'],
  imageCaptionQueries: []
};

describe('multiQueryRecall collection filter routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getForbidCollectionIdListMock.mockResolvedValue([]);
    filterCollectionByMetadataMock.mockResolvedValue([]);
    embeddingRecallMock.mockResolvedValue({
      tokens: 0,
      textEmbeddingRecallResults: [],
      imageCaptionEmbeddingRecallResults: [],
      imageVectorRecallResults: []
    });
    fullTextRecallMock.mockResolvedValue({
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    });
  });

  it('calls filterCollectionByMetadata with provided collectionFilterMatch', async () => {
    await multiQueryRecall({ ...baseParams });
    expect(filterCollectionByMetadataMock).toHaveBeenCalledExactlyOnceWith({
      teamId: 'team',
      datasetIds: ['dataset'],
      collectionFilterMatch: '{}',
      metadataFilterEnabled: true
    });
  });

  // NFR-8（越权召回 = 0）：权限可读集合必须在召回阶段生效，空集合不得回退为「全部可读」。
  it('skips recall entirely when the readable set is empty', async () => {
    const result = await multiQueryRecall({ ...baseParams, readableCollectionIdList: [] });

    expect(result).toEqual({
      tokens: 0,
      textEmbeddingRecallResults: [],
      imageCaptionEmbeddingRecallResults: [],
      imageVectorRecallResults: [],
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    });
    expect(embeddingRecallMock).not.toHaveBeenCalled();
    expect(fullTextRecallMock).not.toHaveBeenCalled();
  });

  it('skips recall when the readable set does not intersect the metadata filter', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(['metadata-only']);

    const result = await multiQueryRecall({
      ...baseParams,
      readableCollectionIdList: ['readable-only']
    });

    expect(result.tokens).toBe(0);
    expect(embeddingRecallMock).not.toHaveBeenCalled();
    expect(fullTextRecallMock).not.toHaveBeenCalled();
  });

  it('passes the readable set to both engines when the metadata filter is undefined', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);

    await multiQueryRecall({ ...baseParams, readableCollectionIdList: ['readable-a'] });

    expect(embeddingRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ filterCollectionIdList: ['readable-a'] })
    );
    expect(fullTextRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ filterCollectionIdList: ['readable-a'] })
    );
  });

  it('passes the intersection of the readable set and the metadata filter', async () => {
    const sharedCollectionId = '6b277e6c0c4d0f7bff04abcd';
    filterCollectionByMetadataMock.mockResolvedValue(['a', sharedCollectionId]);

    await multiQueryRecall({
      ...baseParams,
      readableCollectionIdList: [sharedCollectionId.toUpperCase(), 'c']
    });

    expect(embeddingRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ filterCollectionIdList: [sharedCollectionId] })
    );
    expect(fullTextRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ filterCollectionIdList: [sharedCollectionId] })
    );
  });

  it('does not set a collection filter when both inputs are undefined', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);

    await multiQueryRecall({ ...baseParams });

    expect(embeddingRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ filterCollectionIdList: undefined })
    );
  });

  it('passes stopSignal to embeddingRecall and fullTextRecall', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);
    const stopController = new AbortController();

    await multiQueryRecall({ ...baseParams, stopSignal: stopController.signal });

    expect(embeddingRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ stopSignal: stopController.signal })
    );
    expect(fullTextRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ stopSignal: stopController.signal })
    );
  });

  it('skips filter queries and recall engines when stopSignal is already aborted', async () => {
    const stopController = new AbortController();
    stopController.abort();

    const result = await multiQueryRecall({ ...baseParams, stopSignal: stopController.signal });

    expect(result).toEqual({
      tokens: 0,
      textEmbeddingRecallResults: [],
      imageCaptionEmbeddingRecallResults: [],
      imageVectorRecallResults: [],
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    });
    expect(getForbidCollectionIdListMock).not.toHaveBeenCalled();
    expect(filterCollectionByMetadataMock).not.toHaveBeenCalled();
    expect(embeddingRecallMock).not.toHaveBeenCalled();
    expect(fullTextRecallMock).not.toHaveBeenCalled();
  });
});
