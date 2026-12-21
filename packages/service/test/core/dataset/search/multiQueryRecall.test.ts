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

import {
  buildNativeRecallGroupSpecs,
  multiQueryRecall
} from '@fastgpt/service/core/dataset/search/defaultRecall/multiQueryRecall';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { MAX_SEARCH_EMBEDDING_MODEL_GROUPS } from '@fastgpt/global/core/dataset/search/utils';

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
      embeddingUsages: [],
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
      embeddingUsages: [],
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

  it('groups datasets by embedding model, keeps fullTextRecall single-group, and enforces group limit', () => {
    const modelA = { modelId: 'm-a', model: 'emb-a' } as any;
    const modelB = { modelId: 'm-b', model: 'emb-b' } as any;

    const specs = buildNativeRecallGroupSpecs({
      searchMode: DatasetSearchModeEnum.embedding,
      datasetIds: [
        '68ad85a7463006c963799a01',
        '68AD85A7463006C963799A02',
        '68ad85a7463006c963799a03'
      ],
      model: modelA,
      datasetModels: [
        { datasetId: '68ad85a7463006c963799a01', model: modelA },
        { datasetId: '68ad85a7463006c963799a02', model: modelB },
        { datasetId: '68ad85a7463006c963799a03', model: modelA }
      ]
    });
    expect(specs).toEqual([
      { model: modelA, datasetIds: ['68ad85a7463006c963799a01', '68ad85a7463006c963799a03'] },
      { model: modelB, datasetIds: ['68ad85a7463006c963799a02'] }
    ]);

    const fullTextSpecs = buildNativeRecallGroupSpecs({
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      datasetIds: ['ds-1', 'ds-2'],
      model: modelA,
      datasetModels: [
        { datasetId: 'ds-1', model: modelA },
        { datasetId: 'ds-2', model: modelB }
      ]
    });
    expect(fullTextSpecs).toHaveLength(1);
    expect(fullTextSpecs[0]?.datasetIds).toEqual(['ds-1', 'ds-2']);

    const tooManyModels = Array.from({ length: MAX_SEARCH_EMBEDDING_MODEL_GROUPS + 1 }, (_, i) => ({
      datasetId: `ds-${i}`,
      model: { modelId: `m-${i}`, model: `emb-${i}` } as any
    }));
    expect(() =>
      buildNativeRecallGroupSpecs({
        searchMode: DatasetSearchModeEnum.embedding,
        datasetIds: tooManyModels.map((item) => item.datasetId),
        model: modelA,
        datasetModels: tooManyModels
      })
    ).toThrow('At most 10 distinct embedding models');
  });

  it('bounds multi-group concurrency, aborts siblings on first error, and preserves completed usages on external abort', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);
    const makeModel = (id: string) => ({ modelId: id, model: id }) as any;

    let active = 0;
    let maxActive = 0;
    embeddingRecallMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return {
        tokens: 10,
        textEmbeddingRecallResults: [],
        imageCaptionEmbeddingRecallResults: [],
        imageVectorRecallResults: []
      };
    });
    const groups = Array.from({ length: 5 }, (_, i) => ({
      model: makeModel(`m-${i}`),
      datasetIds: [`ds-${i}`]
    }));
    const concRes = await multiQueryRecall({
      ...baseParams,
      datasetIds: groups.flatMap((g) => g.datasetIds),
      groups,
      fullTextLimit: 0,
      concurrency: 2
    });
    expect(maxActive).toBe(2);
    expect(concRes.tokens).toBe(50);
    expect(concRes.embeddingUsages).toHaveLength(5);

    let siblingAborted = false;
    let fullTextAborted = false;
    embeddingRecallMock.mockImplementation(
      async ({ datasetIds, stopSignal }: { datasetIds: string[]; stopSignal?: AbortSignal }) => {
        if (datasetIds[0] === 'ds-fail') {
          throw new Error('embedding provider down');
        }
        return await new Promise((resolve) => {
          const done = () => {
            siblingAborted = true;
            resolve({
              tokens: 0,
              textEmbeddingRecallResults: [],
              imageCaptionEmbeddingRecallResults: [],
              imageVectorRecallResults: []
            });
          };
          if (stopSignal?.aborted) return done();
          stopSignal?.addEventListener('abort', done, { once: true });
        });
      }
    );
    fullTextRecallMock.mockImplementation(
      async ({ stopSignal }: { stopSignal?: AbortSignal }) =>
        await new Promise((resolve) => {
          const done = () => {
            fullTextAborted = true;
            resolve({ textFullTextRecallResults: [], imageCaptionFullTextRecallResults: [] });
          };
          if (stopSignal?.aborted) return done();
          stopSignal?.addEventListener('abort', done, { once: true });
        })
    );
    await expect(
      multiQueryRecall({
        ...baseParams,
        datasetIds: ['ds-fail', 'ds-slow'],
        groups: [
          { model: makeModel('m-fail'), datasetIds: ['ds-fail'] },
          { model: makeModel('m-slow'), datasetIds: ['ds-slow'] }
        ]
      })
    ).rejects.toThrow('embedding provider down');
    expect(siblingAborted).toBe(true);
    expect(fullTextAborted).toBe(true);

    const externalController = new AbortController();
    embeddingRecallMock.mockImplementation(
      async ({ datasetIds, stopSignal }: { datasetIds: string[]; stopSignal?: AbortSignal }) => {
        if (datasetIds[0] === 'ds-done') {
          externalController.abort();
          return {
            tokens: 18,
            textEmbeddingRecallResults: [],
            imageCaptionEmbeddingRecallResults: [],
            imageVectorRecallResults: []
          };
        }
        return await new Promise((_, reject) => {
          if (stopSignal?.aborted) return reject(new Error('aborted'));
          stopSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
    );
    const partialRes = await multiQueryRecall({
      ...baseParams,
      datasetIds: ['ds-done', 'ds-cancelled'],
      groups: [
        { model: makeModel('m-done'), datasetIds: ['ds-done'] },
        { model: makeModel('m-cancelled'), datasetIds: ['ds-cancelled'] }
      ],
      fullTextLimit: 0,
      stopSignal: externalController.signal
    });
    expect(partialRes.tokens).toBe(18);
    expect(partialRes.embeddingUsages).toEqual([{ model: makeModel('m-done'), inputTokens: 18 }]);
  });
});
