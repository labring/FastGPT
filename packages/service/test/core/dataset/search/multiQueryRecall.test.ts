import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AIModelDataSchema,
  type EmbeddingModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { MAX_SEARCH_EMBEDDING_MODEL_GROUPS } from '@fastgpt/global/core/dataset/search/utils';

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
  MAX_RECALL_GROUP_CONCURRENCY,
  buildNativeRecallGroupSpecs,
  multiQueryRecall
} from '@fastgpt/service/core/dataset/search/defaultRecall/multiQueryRecall';

const makeEmbeddingModel = (id: string, name = id): EmbeddingModelDataType =>
  AIModelDataSchema.parse({
    scope: 'system',
    isActive: true,
    modelId: id,
    model: name,
    name,
    provider: 'OpenAI',
    type: 'embedding',
    config: { defaultToken: 512, maxToken: 8192, weight: 1 }
  }) as EmbeddingModelDataType;

const defaultModel = makeEmbeddingModel('507f1f77bcf86cd799439000', 'embedding');

const baseParams = {
  metadataFilterEnabled: true,
  teamId: 'team',
  datasetIds: ['dataset'],
  groups: [{ model: defaultModel, datasetIds: ['dataset'] }],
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
    embeddingRecallMock.mockImplementation(async ({ model, onEmbeddingUsage }) => {
      onEmbeddingUsage?.({ model, inputTokens: 0 });
      return {
        tokens: 0,
        textEmbeddingRecallResults: [],
        imageCaptionEmbeddingRecallResults: [],
        imageVectorRecallResults: []
      };
    });
    fullTextRecallMock.mockResolvedValue({
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    });
  });

  it('distinguishes an explicit embedding zero from no call', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);
    const result = await multiQueryRecall({ ...baseParams });
    expect(embeddingRecallMock).toHaveBeenCalledOnce();
    expect(result.embeddingUsages).toEqual([{ model: defaultModel, inputTokens: 0 }]);
    expect((await multiQueryRecall({ ...baseParams, embeddingLimit: 0 })).embeddingUsages).toEqual(
      []
    );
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

  it('forwards stopSignal directly for single-task recall and links external abort across parallel branches', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);

    // 单任务（仅向量）直通外部 stopSignal，零额外控制器开销
    const singleTaskController = new AbortController();
    await multiQueryRecall({
      ...baseParams,
      fullTextLimit: 0,
      stopSignal: singleTaskController.signal
    });
    expect(embeddingRecallMock).toHaveBeenCalledWith(
      expect.objectContaining({ stopSignal: singleTaskController.signal })
    );

    // 单模型混合检索（向量 + 全文并行）在途期间联动外部 stopSignal
    let embeddingSignal: AbortSignal | undefined;
    let fullTextSignal: AbortSignal | undefined;
    let releaseEmbedding!: () => void;
    let releaseFullText!: () => void;
    embeddingRecallMock.mockImplementationOnce(
      async ({ stopSignal }: { stopSignal?: AbortSignal }) => {
        embeddingSignal = stopSignal;
        await new Promise<void>((resolve) => {
          releaseEmbedding = resolve;
        });
        return {
          tokens: 0,
          textEmbeddingRecallResults: [],
          imageCaptionEmbeddingRecallResults: [],
          imageVectorRecallResults: []
        };
      }
    );
    fullTextRecallMock.mockImplementationOnce(
      async ({ stopSignal }: { stopSignal?: AbortSignal }) => {
        fullTextSignal = stopSignal;
        await new Promise<void>((resolve) => {
          releaseFullText = resolve;
        });
        return { textFullTextRecallResults: [], imageCaptionFullTextRecallResults: [] };
      }
    );
    const mixedController = new AbortController();
    const mixedPromise = multiQueryRecall({ ...baseParams, stopSignal: mixedController.signal });
    await vi.waitFor(() => {
      expect(embeddingSignal).toBeDefined();
      expect(fullTextSignal).toBeDefined();
    });
    expect(embeddingSignal?.aborted).toBe(false);
    expect(fullTextSignal?.aborted).toBe(false);
    mixedController.abort();
    expect(embeddingSignal?.aborted).toBe(true);
    expect(fullTextSignal?.aborted).toBe(true);
    releaseEmbedding();
    releaseFullText();
    await mixedPromise;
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

  it.each(['vectorFirst', 'fullTextFirst'] as const)(
    'aborts the sibling branch immediately in single-model mixedRecall when one branch fails (%s)',
    async (firstFailBranch) => {
      filterCollectionByMetadataMock.mockResolvedValue(undefined);
      const primaryError = new Error(`${firstFailBranch} failed`);
      let siblingSignal: AbortSignal | undefined;
      let siblingAbortedBeforeFinish = false;

      embeddingRecallMock.mockImplementationOnce(
        async ({ stopSignal }: { stopSignal?: AbortSignal }) => {
          if (firstFailBranch === 'vectorFirst') {
            throw primaryError;
          }
          siblingSignal = stopSignal;
          return await new Promise((resolve) => {
            const finish = () => {
              siblingAbortedBeforeFinish = Boolean(stopSignal?.aborted);
              resolve({
                tokens: 0,
                textEmbeddingRecallResults: [],
                imageCaptionEmbeddingRecallResults: [],
                imageVectorRecallResults: []
              });
            };
            if (stopSignal?.aborted) return finish();
            stopSignal?.addEventListener('abort', finish, { once: true });
          });
        }
      );

      fullTextRecallMock.mockImplementationOnce(
        async ({ stopSignal }: { stopSignal?: AbortSignal }) => {
          if (firstFailBranch === 'fullTextFirst') {
            throw primaryError;
          }
          siblingSignal = stopSignal;
          return await new Promise((resolve) => {
            const finish = () => {
              siblingAbortedBeforeFinish = Boolean(stopSignal?.aborted);
              resolve({ textFullTextRecallResults: [], imageCaptionFullTextRecallResults: [] });
            };
            if (stopSignal?.aborted) return finish();
            stopSignal?.addEventListener('abort', finish, { once: true });
          });
        }
      );

      await expect(multiQueryRecall({ ...baseParams })).rejects.toBe(primaryError);
      expect(siblingSignal?.aborted).toBe(true);
      expect(siblingAbortedBeforeFinish).toBe(true);
    }
  );

  it('groups datasets by embedding model, keeps fullTextRecall single-group, and enforces group limit', () => {
    const modelA = makeEmbeddingModel('507f1f77bcf86cd7994390a1', 'emb-a');
    const modelB = makeEmbeddingModel('507f1f77bcf86cd7994390a2', 'emb-b');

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
      model: makeEmbeddingModel(`507f1f77bcf86cd7994390${String(i).padStart(2, '0')}`, `emb-${i}`)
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

  it('bounds multi-group concurrency to production limit 4, aborts siblings on first error, and preserves completed usages on external abort', async () => {
    filterCollectionByMetadataMock.mockResolvedValue(undefined);

    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    embeddingRecallMock.mockImplementation(
      async ({
        model,
        onEmbeddingUsage
      }: {
        model: EmbeddingModelDataType;
        onEmbeddingUsage?: (usage: { model: EmbeddingModelDataType; inputTokens: number }) => void;
      }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        onEmbeddingUsage?.({ model, inputTokens: 10 });
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
          if (resolvers.length >= MAX_RECALL_GROUP_CONCURRENCY) {
            resolvers.shift()?.();
          }
        });
        active -= 1;
        return {
          tokens: 10,
          textEmbeddingRecallResults: [],
          imageCaptionEmbeddingRecallResults: [],
          imageVectorRecallResults: []
        };
      }
    );
    const groups = Array.from({ length: MAX_RECALL_GROUP_CONCURRENCY + 1 }, (_, i) => ({
      model: makeEmbeddingModel(`507f1f77bcf86cd7994391${String(i).padStart(2, '0')}`, `m-${i}`),
      datasetIds: [`ds-${i}`]
    }));
    const concPromise = multiQueryRecall({
      ...baseParams,
      datasetIds: groups.flatMap((g) => g.datasetIds),
      groups,
      fullTextLimit: 0
    });
    await vi.waitFor(() => {
      expect(maxActive).toBe(MAX_RECALL_GROUP_CONCURRENCY);
    });
    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await Promise.resolve();
    }
    const concRes = await concPromise;
    expect(maxActive).toBe(MAX_RECALL_GROUP_CONCURRENCY);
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
          {
            model: makeEmbeddingModel('507f1f77bcf86cd799439201', 'm-fail'),
            datasetIds: ['ds-fail']
          },
          {
            model: makeEmbeddingModel('507f1f77bcf86cd799439202', 'm-slow'),
            datasetIds: ['ds-slow']
          }
        ]
      })
    ).rejects.toThrow('embedding provider down');
    expect(siblingAborted).toBe(true);
    expect(fullTextAborted).toBe(true);

    const externalController = new AbortController();
    const doneModel = makeEmbeddingModel('507f1f77bcf86cd799439301', 'm-done');
    const cancelledModel = makeEmbeddingModel('507f1f77bcf86cd799439302', 'm-cancelled');
    embeddingRecallMock.mockImplementation(
      async ({
        datasetIds,
        model,
        stopSignal,
        onEmbeddingUsage
      }: {
        datasetIds: string[];
        model: EmbeddingModelDataType;
        stopSignal?: AbortSignal;
        onEmbeddingUsage?: (usage: { model: EmbeddingModelDataType; inputTokens: number }) => void;
      }) => {
        if (datasetIds[0] === 'ds-done') {
          onEmbeddingUsage?.({ model, inputTokens: 18 });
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
        { model: doneModel, datasetIds: ['ds-done'] },
        { model: cancelledModel, datasetIds: ['ds-cancelled'] }
      ],
      fullTextLimit: 0,
      stopSignal: externalController.signal
    });
    expect(partialRes.tokens).toBe(18);
    expect(partialRes.embeddingUsages).toEqual([{ model: doneModel, inputTokens: 18 }]);
  });
});
