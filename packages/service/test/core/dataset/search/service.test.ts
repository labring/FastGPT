import { setTestProLicense } from '../../../utils/instanceConfig';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetSearchInput } from '@fastgpt/global/core/dataset/search/type';
import {
  DatasetSearchParamsSchema,
  DatasetSearchResultSchema
} from '@fastgpt/global/core/dataset/search/type';
import { createModelHandle } from '../../../../core/ai/model/catalog/handle';
import { resolveAutoRerankModel } from '../../../../core/dataset/search/autoRerank';
import type { DatasetSearchProps } from '../../../../core/dataset/search/type';
import { search } from '../../../../core/dataset/search/service';

// 仅替换显式端口；导入搜索编排不需要 mock 权限、数据库、模型目录或存储模块。
const mocks = {
  auth: vi.fn(),
  readable: vi.fn(),
  models: vi.fn(),
  recall: vi.fn(),
  signImage: vi.fn()
};

const actor = {
  teamId: '507f1f77bcf86cd799439001',
  tmbId: '507f1f77bcf86cd799439002',
  isRoot: false
};
const ids = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'];
const embedding = {
  provider: 'test',
  model: 'embed',
  name: 'Embedding',
  modelId: 'embedding-model',
  scope: 'system' as const,
  type: ModelTypeEnum.embedding,
  config: { defaultToken: 512, maxToken: 8192, weight: 0 }
};
const llm = {
  provider: 'test',
  model: 'llm',
  name: 'LLM',
  modelId: 'llm-model',
  scope: 'system' as const,
  type: ModelTypeEnum.llm,
  config: { maxContext: 32000, maxResponse: 4000, quoteMaxToken: 16000 }
};
const rerank = {
  provider: 'test',
  model: 'rerank',
  name: 'Rerank',
  modelId: 'rerank-model',
  scope: 'system' as const,
  type: ModelTypeEnum.rerank,
  config: {}
};
const run = (
  params: DatasetSearchInput = { scope: { datasetIds: ids }, query: { text: 'question' } },
  overrides: {
    params?: DatasetSearchProps['params'];
    context?: Partial<DatasetSearchProps['context']>;
    deps?: Partial<DatasetSearchProps['deps']>;
  } = {}
) => {
  const deps = {
    permissions: { loadReadableDataset: mocks.auth, resolveReadableCollectionIds: mocks.readable },
    resolveModels: mocks.models,
    images: {
      isAuthorizedKey: ({ key, teamId }: { key: string; teamId: string }) =>
        key.startsWith(`temp/${teamId}/`),
      createQueryUrl: mocks.signImage
    },
    recall: async (recallProps: Parameters<DatasetSearchProps['deps']['recall']>[0]) => {
      const result = await mocks.recall(recallProps);
      if (result && recallProps.onStageUsage) {
        if (result.queryExtensionResult) {
          recallProps.onStageUsage({ queryExtensionResult: result.queryExtensionResult });
        }
        if (result.imageCaptionResult) {
          recallProps.onStageUsage({ imageCaptionResult: result.imageCaptionResult });
        }
        if (Array.isArray(result.embeddingUsages) && result.embeddingUsages.length > 0) {
          recallProps.onStageUsage({ embeddingUsages: result.embeddingUsages });
        } else if (
          typeof result.embeddingTokens === 'number' &&
          result.embeddingTokens > 0 &&
          recallProps.model
        ) {
          recallProps.onStageUsage({
            embeddingUsages: [{ model: recallProps.model, inputTokens: result.embeddingTokens }]
          });
        }
        if (typeof result.reRankInputTokens === 'number' && result.reRankInputTokens > 0) {
          recallProps.onStageUsage({ reRankInputTokens: result.reRankInputTokens });
        }
      }
      return result;
    },
    beforeSearch: vi.fn(async () => {}),
    onUsage: vi.fn<DatasetSearchProps['deps']['onUsage']>(async () => {}),
    onSearched: vi.fn(async () => {}),
    ...overrides.deps
  };
  return {
    deps,
    promise: search({
      params: overrides.params ?? DatasetSearchParamsSchema.parse(params),
      context: { actor, capabilities: { metadataFilter: false }, ...overrides.context },
      deps
    })
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  setTestProLicense(false);
  mocks.auth.mockImplementation(async ({ datasetId }) => ({
    _id: datasetId,
    teamId: actor.teamId,
    name: datasetId,
    type: 'dataset',
    vectorModelId: embedding.modelId
  }));
  mocks.readable.mockResolvedValue(undefined);
  mocks.models.mockImplementation(async ({ datasets, rerank: rerankConfig, queryExtension }) => ({
    embeddings: datasets.map(() => embedding),
    rerank: rerankConfig.enabled ? rerank : undefined,
    queryExtension: queryExtension.enabled ? llm : undefined
  }));
  mocks.signImage.mockResolvedValue('https://files.example.com/signed');
  mocks.recall.mockImplementation(async (params) => ({
    searchRes: [],
    embeddingTokens: 10,
    reRankInputTokens: 0,
    searchMode: params.searchMode,
    limit: params.limit,
    similarity: params.similarity,
    usingReRank: false,
    usingSimilarityFilter: true
  }));
});

describe('member knowledge search orchestration', () => {
  it.each([{ topk: 1 }, { topk: 100 }])(
    'skips token filtering for a topk budget: %j',
    async (budget) => {
      await run({ scope: { datasetIds: ids }, query: { text: 'q' }, result: budget }).promise;
      expect(mocks.recall).toHaveBeenCalledWith(
        expect.objectContaining({ topk: budget.topk, limit: Infinity })
      );
    }
  );

  it('passes a large token-only budget through without applying a topk cap', async () => {
    await run({ scope: { datasetIds: ids }, query: { text: 'q' }, result: { maxTokens: 25000 } })
      .promise;
    expect(mocks.recall.mock.calls[0][0].limit).toBe(25000);
    expect(mocks.recall.mock.calls[0][0]).not.toHaveProperty('topk');
  });
  it('keeps normalized legacy numeric options independent from the new HTTP contract', async () => {
    const params = DatasetSearchParamsSchema.parse({
      scope: { datasetIds: ids },
      query: { text: 'q' }
    });
    params.result = { maxTokens: 0.5, similarity: -1 };
    params.retrieval.embeddingWeight = 1.25;
    await run(undefined, { params }).promise;
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 0.5, similarity: -1, embeddingWeight: 1.25 })
    );
  });

  it('authorizes every distinct dataset, applies collection permissions and invokes business hooks once', async () => {
    mocks.readable.mockResolvedValue(['readable-collection']);
    const { deps, promise } = run({
      scope: { datasetIds: [ids[0], ids[0], ids[1]] },
      query: { text: ' question ' }
    });
    const result = await promise;
    expect(mocks.auth.mock.calls.map(([params]) => params.datasetId)).toEqual(ids);
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: ids,
        textQueries: ['question'],
        readableCollectionIdList: ['readable-collection'],
        limit: Infinity,
        topk: 20,
        similarity: 0
      })
    );
    expect(deps.beforeSearch).toHaveBeenCalledTimes(1);
    expect(deps.onUsage).toHaveBeenCalledExactlyOnceWith({
      items: [
        {
          phase: 'embedding',
          model: embedding,
          inputTokens: 10,
          outputTokens: 0,
          usedUserOpenAIKey: false
        }
      ]
    });
    expect(deps.onSearched).toHaveBeenCalledTimes(1);
    expect(result.meta).toMatchObject({
      searchMode: 'embedding',
      maxTokens: undefined,
      usingSimilarityFilter: true
    });
    expect(DatasetSearchResultSchema.parse(result).meta.maxTokens).toBeUndefined();
  });

  it('does not execute or bill when any requested dataset is inaccessible', async () => {
    mocks.auth.mockRejectedValueOnce(new Error('access denied'));
    const { deps, promise } = run();
    await expect(promise).rejects.toThrow('access denied');
    expect(deps.beforeSearch).not.toHaveBeenCalled();
    expect(mocks.recall).not.toHaveBeenCalled();
    expect(deps.onUsage).not.toHaveBeenCalled();
  });

  it('rejects unauthorized auxiliary models before policies, retrieval and billing', async () => {
    mocks.models.mockRejectedValueOnce(new Error('model access denied'));
    const { deps, promise } = run({
      scope: { datasetIds: ids },
      query: { text: 'q' },
      rerank: { enabled: true },
      queryExtension: { enabled: true }
    });
    await expect(promise).rejects.toThrow('model access denied');
    expect(mocks.models).toHaveBeenCalledWith(
      expect.objectContaining({
        actor,
        rerank: { enabled: true, weight: 0.5 },
        queryExtension: { enabled: true, background: '' }
      })
    );
    expect(deps.beforeSearch).not.toHaveBeenCalled();
    expect(mocks.recall).not.toHaveBeenCalled();
    expect(deps.onUsage).not.toHaveBeenCalled();
  });

  it.each([
    { teamId: 'other-team', type: 'dataset' },
    { teamId: actor.teamId, type: 'folder' }
  ])('rejects invalid resource scope even for a root actor', async (dataset) => {
    mocks.auth.mockResolvedValue(dataset);
    const { promise } = run(undefined, { context: { actor: { ...actor, isRoot: true } } });
    if (dataset.type === 'folder') {
      await expect(promise).rejects.toMatchObject({
        name: 'UserConfigError',
        message: 'Search targets must be datasets, not folders',
        displayMessage: 'dataset:search_targets_must_be_datasets'
      });
    } else {
      await expect(promise).rejects.toBeDefined();
    }
    expect(mocks.recall).not.toHaveBeenCalled();
  });

  it('supports multi-embedding joint search with auto default rerank and per-model embedding billing', async () => {
    const embedding2 = { ...embedding, modelId: 'different-model', name: 'Embedding 2' };
    mocks.models.mockResolvedValue({
      embeddings: [embedding, embedding2],
      rerank
    });
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 35,
      embeddingUsages: [
        { model: embedding, inputTokens: 15 },
        { model: embedding2, inputTokens: 20 }
      ],
      reRankInputTokens: 25,
      searchMode: 'embedding',
      limit: Infinity,
      similarity: 0,
      usingReRank: true,
      usingSimilarityFilter: true
    });

    const { deps, promise } = run();
    const result = await promise;

    expect(mocks.models).toHaveBeenCalledWith(
      expect.objectContaining({
        allowAutoRerank: true
      })
    );
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetModels: [
          { datasetId: ids[0], model: embedding },
          { datasetId: ids[1], model: embedding2 }
        ],
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: rerank,
        rerankWeight: 1
      })
    );
    expect(deps.onUsage).toHaveBeenCalledExactlyOnceWith({
      items: [
        {
          phase: 'embedding',
          model: embedding,
          inputTokens: 15,
          outputTokens: 0,
          usedUserOpenAIKey: false
        },
        {
          phase: 'embedding',
          model: embedding2,
          inputTokens: 20,
          outputTokens: 0,
          usedUserOpenAIKey: false
        },
        {
          phase: 'rerank',
          model: rerank,
          inputTokens: 25,
          outputTokens: 0,
          usedUserOpenAIKey: false
        }
      ]
    });
    expect(result.meta).toMatchObject({
      usingReRank: true,
      usingSimilarityFilter: true
    });
  });

  it('rejects multi-embedding non-fullText search when no default rerank model is available while still allowing fullTextRecall', async () => {
    const embedding2 = { ...embedding, modelId: 'different-model', name: 'Embedding 2' };
    mocks.models.mockResolvedValue({
      embeddings: [embedding, embedding2],
      rerank: undefined
    });
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      embeddingUsages: [],
      reRankInputTokens: 0,
      searchMode: 'fullTextRecall',
      limit: Infinity,
      similarity: 0.6,
      usingReRank: false,
      usingSimilarityFilter: false
    });

    const { deps, promise } = run();
    await expect(promise).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });
    expect(mocks.recall).not.toHaveBeenCalled();
    expect(deps.onUsage).not.toHaveBeenCalled();

    mocks.models.mockClear();
    await run({
      scope: { datasetIds: ids },
      query: { text: 'question' },
      retrieval: { mode: DatasetSearchModeEnum.fullTextRecall }
    }).promise;
    expect(mocks.models).toHaveBeenCalledWith(
      expect.objectContaining({
        allowAutoRerank: false
      })
    );
  });

  it('marks isAutoReRank accurately across mixedRecall auto-rerank vs explicit rerank', async () => {
    const embedding2 = { ...embedding, modelId: 'different-model', name: 'Embedding 2' };
    mocks.models.mockResolvedValue({
      embeddings: [embedding, embedding2],
      rerank
    });
    mocks.recall.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 20,
      reRankInputTokens: 15,
      searchMode: 'mixedRecall',
      limit: Infinity,
      similarity: 0.99,
      usingReRank: true,
      usingSimilarityFilter: false
    });

    const autoResult = await run({
      scope: { datasetIds: ids },
      query: { text: 'question' },
      retrieval: { mode: DatasetSearchModeEnum.mixedRecall },
      result: { similarity: 0.99 }
    }).promise;

    expect(mocks.recall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        searchMode: DatasetSearchModeEnum.mixedRecall,
        usingReRank: true,
        isAutoReRank: true,
        rerankWeight: 1
      })
    );
    expect(autoResult.meta).toMatchObject({
      usingReRank: true,
      usingSimilarityFilter: false
    });

    mocks.recall.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 20,
      reRankInputTokens: 15,
      searchMode: 'mixedRecall',
      limit: Infinity,
      similarity: 0.5,
      usingReRank: true,
      usingSimilarityFilter: true
    });

    const explicitResult = await run({
      scope: { datasetIds: ids },
      query: { text: 'question' },
      retrieval: { mode: DatasetSearchModeEnum.mixedRecall },
      rerank: { enabled: true, weight: 0.6 },
      result: { similarity: 0.5 }
    }).promise;

    expect(mocks.recall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        searchMode: DatasetSearchModeEnum.mixedRecall,
        usingReRank: true,
        isAutoReRank: false,
        rerankWeight: 0.6
      })
    );
    expect(explicitResult.meta).toMatchObject({
      usingReRank: true,
      usingSimilarityFilter: true
    });
  });

  it('rejects foreign image keys before signing and supports image-only searches', async () => {
    await expect(
      run({ scope: { datasetIds: ids }, query: { imageKeys: ['temp/other-team/query.png'] } })
        .promise
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      message: 'Query images must be temporary files uploaded by the current team',
      displayMessage: 'dataset:search_query_images_must_belong_to_team'
    });
    expect(mocks.signImage).not.toHaveBeenCalled();
    await run({
      scope: { datasetIds: ids },
      query: { imageKeys: [`temp/${actor.teamId}/query.png`] }
    }).promise;
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        textQueries: [],
        imageQueries: ['https://files.example.com/signed']
      })
    );
  });

  it('serializes validated filters and refuses unsupported filters instead of expanding the search scope', async () => {
    const params: DatasetSearchInput = {
      scope: {
        datasetIds: ids,
        filter: {
          tags: {
            and: [
              { tag: 'version', op: '$eq', value: 1 },
              { tag: 'missing', op: '$empty' }
            ],
            or: [{ tag: 'name', op: '$contains', value: 'text' }]
          },
          collectionIds: [ids[0]],
          createTime: { gte: '2026-01-01T00:00:00Z' }
        }
      },
      query: { text: 'q' }
    };
    await expect(run(params).promise).rejects.toMatchObject({
      name: 'UserConfigError',
      message: 'Dataset search filters are not supported in this edition',
      displayMessage: 'dataset:search_filters_unsupported'
    });
    // 全局开关关闭时，显式能力仍能完整传到召回适配器。
    await run(params, { context: { capabilities: { metadataFilter: true } } }).promise;
    expect(mocks.recall.mock.calls[0][0].metadataFilterEnabled).toBe(true);
    expect(JSON.parse(mocks.recall.mock.calls[0][0].collectionFilterMatch)).toEqual({
      collectionIds: [ids[0]],
      createTime: { $gte: '2026-01-01T00:00:00Z' },
      tags: {
        $and: [{ version: { $eq: 1 } }, { missing: { $empty: true } }],
        $or: [{ name: { $contains: 'text' } }]
      }
    });
  });

  it('accounts for every actually executed model phase without calculating monetary amounts', async () => {
    mocks.models.mockResolvedValue({
      embeddings: [embedding, embedding],
      rerank,
      queryExtension: llm,
      imageCaption: llm
    });
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 10,
      reRankInputTokens: 20,
      searchMode: 'mixedRecall',
      limit: 1000,
      similarity: 0,
      usingReRank: true,
      usingSimilarityFilter: true,
      queryExtensionResult: {
        inputTokens: 30,
        outputTokens: 40,
        cacheReadTokens: 12,
        cacheCreationTokens: 0,
        embeddingTokens: 50,
        usedUserOpenAIKey: true
      },
      imageCaptionResult: {
        inputTokens: 60,
        outputTokens: 70,
        cacheReadTokens: 0,
        cacheCreationTokens: 24,
        usedUserOpenAIKey: false
      }
    });
    const { deps, promise } = run({
      scope: { datasetIds: ids },
      query: { text: 'q' },
      rerank: { enabled: true, modelId: rerank.modelId, weight: 0, candidateNum: 20 },
      queryExtension: { enabled: true, modelId: llm.modelId }
    });
    expect((await promise).meta.queryExtensionModelId).toBe(llm.modelId);
    expect(mocks.recall).toHaveBeenCalledWith(expect.objectContaining({ rerankCandidateNum: 20 }));
    const usage = vi.mocked(deps.onUsage).mock.calls[0]?.[0];
    expect(usage).toHaveProperty(
      'items',
      expect.arrayContaining([
        expect.objectContaining({
          phase: 'queryExtension',
          inputTokens: 30,
          outputTokens: 40,
          cacheReadTokens: 12,
          cacheCreationTokens: 0,
          usedUserOpenAIKey: true
        }),
        expect.objectContaining({ phase: 'queryExtensionEmbedding', inputTokens: 50 }),
        expect.objectContaining({ phase: 'rerank', inputTokens: 20 }),
        expect.objectContaining({
          phase: 'imageCaption',
          inputTokens: 60,
          outputTokens: 70,
          cacheReadTokens: 0,
          cacheCreationTokens: 24
        })
      ])
    );
  });

  it('propagates business policy and usage callback failures without rerunning retrieval', async () => {
    const beforeSearch = vi.fn(async () => {
      throw new Error('limit reached');
    });
    await expect(
      run(undefined, {
        deps: { beforeSearch, onUsage: async () => {} }
      }).promise
    ).rejects.toThrow('limit reached');
    expect(mocks.recall).not.toHaveBeenCalled();
    await expect(
      run(undefined, {
        deps: {
          beforeSearch: async () => {},
          onUsage: async () => {
            throw new Error('usage rejected');
          }
        }
      }).promise
    ).rejects.toThrow('usage rejected');
    expect(mocks.recall).toHaveBeenCalledTimes(1);
  });

  it('reports no fabricated usage for a zero-cost empty result', async () => {
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      searchMode: 'fullTextRecall',
      limit: 5000,
      similarity: 0,
      usingReRank: false,
      usingSimilarityFilter: false
    });
    const { deps, promise } = run();
    await promise;
    expect(deps.onUsage).toHaveBeenCalledExactlyOnceWith({ items: [] });
  });
  it('rejects empty scope and incomplete model adapters before retrieval', async () => {
    const params = DatasetSearchParamsSchema.parse({
      scope: { datasetIds: ids },
      query: { text: 'q' }
    });
    await expect(
      run(undefined, { params: { ...params, scope: { datasetIds: [] } } }).promise
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      message: 'At least one dataset is required',
      displayMessage: 'dataset:search_targets_required'
    });
    expect(mocks.auth).not.toHaveBeenCalled();
    mocks.models.mockResolvedValueOnce({ embeddings: [] });
    await expect(run().promise).rejects.toThrow(
      'The search model adapter must resolve one embedding model for each dataset'
    );
    expect(mocks.recall).not.toHaveBeenCalled();
  });

  it('normalizes uppercase 24-hex actor teamId and tmbId for temp image authorization and recall', async () => {
    const hexTeamId = '6b23a389681a1ecb8ac18a01';
    const hexTmbId = '6b23a389681a1ecb8ac18a02';
    const hexDatasetId = '6b23a389681a1ecb8ac18a03';
    const imageKey = `temp/${hexTeamId}/query.png`;
    mocks.auth.mockImplementation(async ({ datasetId }) => ({
      _id: datasetId,
      teamId: hexTeamId,
      type: 'dataset'
    }));
    const isAuthorizedKey = vi.fn(({ key, teamId }: { key: string; teamId: string }) =>
      key.startsWith(`temp/${teamId}/`)
    );

    const { promise } = run(
      {
        scope: { datasetIds: [hexDatasetId.toUpperCase()] },
        query: { text: 'q', imageKeys: [imageKey] }
      },
      {
        context: {
          actor: { teamId: hexTeamId.toUpperCase(), tmbId: hexTmbId.toUpperCase(), isRoot: false },
          capabilities: { metadataFilter: true }
        },
        deps: {
          images: {
            isAuthorizedKey,
            createQueryUrl: async ({ key }) => `https://files.example/${key}`
          }
        }
      }
    );

    await promise;
    expect(isAuthorizedKey).toHaveBeenCalledExactlyOnceWith({
      key: imageKey,
      teamId: hexTeamId
    });
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: hexTeamId,
        tmbId: hexTmbId,
        datasetIds: [hexDatasetId]
      })
    );
  });

  it('3A: distinguishes omitted rerank (triggers auto-rerank) from explicit rerank: { enabled: false } (rejects before recall)', async () => {
    const embeddingB = { ...embedding, modelId: 'embedding-model-b', model: 'embed-b' };
    mocks.models.mockImplementation(
      async ({ datasets, rerank: rerankConfig, allowAutoRerank }) => ({
        embeddings: datasets.map((_: unknown, index: number) =>
          index === 0 ? embedding : embeddingB
        ),
        rerank: rerankConfig.enabled || allowAutoRerank ? rerank : undefined
      })
    );
    mocks.recall.mockImplementation(async (params) => ({
      searchRes: [],
      embeddingTokens: 20,
      embeddingUsages: [
        { model: embedding, inputTokens: 8 },
        { model: embeddingB, inputTokens: 12 }
      ],
      reRankInputTokens: params.usingReRank ? 15 : 0,
      searchMode: params.searchMode,
      limit: params.limit,
      similarity: params.similarity,
      usingReRank: Boolean(params.usingReRank),
      usingSimilarityFilter: false
    }));

    // 1. 省略 rerank -> 跨模型非全文触发自动重排并计入 rerank 用量
    const omittedRun = run({
      scope: { datasetIds: ids },
      query: { text: 'multi model question' },
      retrieval: { mode: DatasetSearchModeEnum.embedding }
    });
    const omittedRes = await omittedRun.promise;
    expect(mocks.models).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rerank: { enabled: false },
        allowAutoRerank: true
      })
    );
    expect(mocks.recall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: rerank,
        rerankWeight: 1
      })
    );
    expect(omittedRes.meta.usingReRank).toBe(true);
    expect(omittedRun.deps.onUsage).toHaveBeenCalledWith({
      items: expect.arrayContaining([
        expect.objectContaining({ phase: 'embedding', model: embedding, inputTokens: 8 }),
        expect.objectContaining({ phase: 'embedding', model: embeddingB, inputTokens: 12 }),
        expect.objectContaining({ phase: 'rerank', model: rerank, inputTokens: 15 })
      ])
    });

    // 2. 显式 rerank: { enabled: false } -> 跨模型非全文直接拒绝，不再降级 RRF
    mocks.recall.mockClear();
    const beforeSearch = vi.fn(async () => {});
    await expect(
      run(
        {
          scope: { datasetIds: ids },
          query: { text: 'multi model question' },
          retrieval: { mode: DatasetSearchModeEnum.embedding },
          rerank: { enabled: false }
        },
        { deps: { beforeSearch } }
      ).promise
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_multi_embedding_rerank_required'
    });
    expect(beforeSearch).not.toHaveBeenCalled();
    expect(mocks.recall).not.toHaveBeenCalled();
  });

  it('5A: rejects searches with more than 10 distinct embedding models before beforeSearch and recall', async () => {
    const elevenIds = Array.from(
      { length: 11 },
      (_, index) => `507f1f77bcf86cd7994391${String(index).padStart(2, '0')}`
    );
    mocks.models.mockResolvedValueOnce({
      embeddings: elevenIds.map((_, index) => ({
        ...embedding,
        modelId: `embed-${index}`,
        model: `embed-${index}`
      }))
    });
    const beforeSearch = vi.fn(async () => {});

    await expect(
      run(
        {
          scope: { datasetIds: elevenIds },
          query: { text: 'too many models' }
        },
        { deps: { beforeSearch } }
      ).promise
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_embedding_models_exceed_limit'
    });
    expect(beforeSearch).not.toHaveBeenCalled();
    expect(mocks.recall).not.toHaveBeenCalled();
  });

  it('P1 #6: normalizes uppercase hex datasetIds and passes authoritative entity IDs to collection auth and recall', async () => {
    const upperId = '507F1F77BCF86CD799439011';
    const lowerId = '507f1f77bcf86cd799439011';
    mocks.auth.mockResolvedValueOnce({
      _id: lowerId,
      teamId: actor.teamId,
      name: 'KB 1',
      type: 'dataset',
      vectorModelId: embedding.modelId
    });

    await run({
      scope: { datasetIds: [upperId, lowerId] },
      query: { text: 'hex id test' }
    }).promise;

    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(mocks.auth).toHaveBeenCalledWith({ actor, datasetId: lowerId });
    expect(mocks.readable).toHaveBeenCalledWith({ actor, datasetIds: [lowerId] });
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [lowerId],
        datasetModels: [{ datasetId: lowerId, model: embedding }]
      })
    );
  });

  it('rejects before recall when omitting rerank and member only has secondary rerank B', async () => {
    const embeddingA: EmbeddingModelDataType = {
      ...embedding,
      modelId: 'embed-a',
      model: 'embed-a',
      type: ModelTypeEnum.embedding,
      isActive: true,
      scope: ModelScopeEnum.system
    };
    const embeddingB: EmbeddingModelDataType = {
      ...embedding,
      modelId: 'embed-b',
      model: 'embed-b',
      type: ModelTypeEnum.embedding,
      isActive: true,
      scope: ModelScopeEnum.system
    };
    const defaultRerankA: RerankModelDataType = {
      ...rerank,
      modelId: 'rerank-default-a',
      model: 'rerank-default-a',
      name: 'Global Default Rerank A',
      type: ModelTypeEnum.rerank,
      isActive: true,
      scope: ModelScopeEnum.system
    };
    const secondaryRerankB: RerankModelDataType = {
      ...rerank,
      modelId: 'rerank-secondary-b',
      model: 'rerank-secondary-b',
      name: 'Secondary Rerank B',
      type: ModelTypeEnum.rerank,
      isActive: true,
      scope: ModelScopeEnum.system
    };
    const modelHandle = createModelHandle({
      models: [embeddingA, embeddingB, defaultRerankA, secondaryRerankB],
      configuredDefaultModelIds: { rerank: defaultRerankA.modelId },
      revision: 1,
      version: 'test-multi-rerank'
    });
    const memberAuthorizedIds = new Set([
      embeddingA.modelId,
      embeddingB.modelId,
      secondaryRerankB.modelId
    ]);

    mocks.models.mockImplementationOnce(
      async ({ datasets, rerank: rerankConfig, allowAutoRerank }) => {
        const embeddings = datasets.map((_: unknown, index: number) =>
          index === 0 ? embeddingA : embeddingB
        );
        const autoRerank =
          !rerankConfig.enabled && allowAutoRerank
            ? await resolveAutoRerankModel({
                modelHandle,
                loadMemberAuth: () => ({
                  actor,
                  authorizedIds: memberAuthorizedIds,
                  verifyWithAssert: false
                })
              })
            : undefined;
        return {
          embeddings,
          rerank: autoRerank
        };
      }
    );

    const { deps, promise } = run({
      scope: { datasetIds: ids },
      query: { text: 'multi model without default rerank permission' },
      retrieval: { mode: DatasetSearchModeEnum.embedding }
    });
    await expect(promise).rejects.toMatchObject({
      name: 'UserError',
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });
    expect(mocks.recall).not.toHaveBeenCalled();
    expect(deps.onUsage).not.toHaveBeenCalled();
  });

  it('rejects multi-embedding explicit rerank enabled when optional default fallback resolves to undefined', async () => {
    const embeddingA: EmbeddingModelDataType = {
      ...embedding,
      modelId: 'embed-explicit-rerank-a',
      model: 'embed-explicit-rerank-a',
      name: 'Embed A',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system
    };
    const embeddingB: EmbeddingModelDataType = {
      ...embedding,
      modelId: 'embed-explicit-rerank-b',
      model: 'embed-explicit-rerank-b',
      name: 'Embed B',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system
    };
    mocks.models.mockResolvedValueOnce({
      embeddings: [embeddingA, embeddingB],
      rerank: undefined
    });

    const { deps, promise } = run({
      scope: { datasetIds: ids },
      query: { text: 'explicit rerank without default model' },
      retrieval: { mode: DatasetSearchModeEnum.embedding },
      rerank: { enabled: true }
    });

    await expect(promise).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });
    expect(deps.beforeSearch).not.toHaveBeenCalled();
    expect(mocks.recall).not.toHaveBeenCalled();
    expect(deps.onUsage).not.toHaveBeenCalled();
  });

  it('strips internal externalTargetFingerprint from search() outbound list and settles single-source stage usages once (#3/#16)', async () => {
    const extId = '507f1f77bcf86cd799439099';
    mocks.auth.mockResolvedValue({
      _id: extId,
      teamId: actor.teamId,
      name: 'External KB',
      type: 'externalDataset'
    });
    mocks.models.mockResolvedValue({
      embeddings: [],
      rerank: undefined
    });
    mocks.recall.mockResolvedValueOnce({
      searchRes: [
        {
          id: 'ext-1',
          q: 'Remote snippet',
          a: '',
          datasetId: extId,
          collectionId: `external:${extId}:doc-1`,
          sourceName: 'Remote.md',
          chunkIndex: 0,
          score: [],
          updateTime: new Date(),
          isExternalDataset: true,
          externalTargetFingerprint: 'v1:must-be-stripped'
        }
      ],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      searchMode: 'embedding',
      limit: 5000,
      similarity: 0,
      usingReRank: false,
      usingSimilarityFilter: false
    });

    const { deps, promise } = run({
      scope: { datasetIds: [extId] },
      query: { text: 'question' }
    });
    const res = await promise;
    expect(res.list).toHaveLength(1);
    expect(res.list[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(DatasetSearchResultSchema.parse(res).list[0]).not.toHaveProperty(
      'externalTargetFingerprint'
    );
    expect(deps.onUsage).toHaveBeenCalledTimes(1);
  });

  it('supports mixing native and external datasets with auto-rerank and rejects explicit rerank disable', async () => {
    const nativeId = '507f1f77bcf86cd799439011';
    const extId = '507f1f77bcf86cd799439099';
    mocks.auth.mockImplementation(async ({ datasetId }: { datasetId: string }) =>
      datasetId === extId
        ? { _id: extId, teamId: actor.teamId, name: 'External KB', type: 'externalDataset' }
        : { _id: nativeId, teamId: actor.teamId, name: 'Native KB', type: 'dataset' }
    );
    mocks.models.mockResolvedValue({
      embeddings: [embedding],
      rerank
    });
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 12,
      embeddingUsages: [{ model: embedding, inputTokens: 12 }],
      reRankInputTokens: 34,
      searchMode: 'embedding',
      limit: 5000,
      similarity: 0,
      usingReRank: true,
      usingSimilarityFilter: false
    });

    const { deps, promise } = run({
      scope: { datasetIds: [nativeId, extId] },
      query: { text: 'hybrid search' }
    });
    const res = await promise;

    expect(res.meta.usingReRank).toBe(true);
    expect(mocks.models).toHaveBeenCalledWith(
      expect.objectContaining({
        allowAutoRerank: true
      })
    );
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [nativeId],
        externalDatasets: [expect.objectContaining({ _id: extId })],
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: rerank,
        rerankWeight: 1
      })
    );
    expect(deps.onUsage).toHaveBeenCalledWith({
      items: [
        {
          phase: 'embedding',
          model: embedding,
          inputTokens: 12,
          outputTokens: 0,
          usedUserOpenAIKey: false
        },
        {
          phase: 'rerank',
          model: rerank,
          inputTokens: 34,
          outputTokens: 0,
          usedUserOpenAIKey: false
        }
      ]
    });

    // 显式关闭 rerank 时直接拒绝多源检索
    mocks.models.mockResolvedValueOnce({ embeddings: [embedding] });
    await expect(
      run({
        scope: { datasetIds: [nativeId, extId] },
        query: { text: 'hybrid search' },
        rerank: { enabled: false }
      }).promise
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_multi_embedding_rerank_required'
    });
  });

  it('triggers auto-rerank when searching across multiple external datasets without native embeddings', async () => {
    const ext1 = '507f1f77bcf86cd799439098';
    const ext2 = '507f1f77bcf86cd799439099';
    mocks.auth.mockImplementation(async ({ datasetId }: { datasetId: string }) => ({
      _id: datasetId,
      teamId: actor.teamId,
      name: `External ${datasetId}`,
      type: 'externalDataset'
    }));
    mocks.models.mockResolvedValue({
      embeddings: [],
      rerank
    });
    mocks.recall.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      embeddingUsages: [],
      reRankInputTokens: 20,
      searchMode: 'embedding',
      limit: 5000,
      similarity: 0,
      usingReRank: true,
      usingSimilarityFilter: false
    });

    const { promise } = run({
      scope: { datasetIds: [ext1, ext2] },
      query: { text: 'multi external' }
    });
    const res = await promise;

    expect(res.meta.usingReRank).toBe(true);
    expect(mocks.recall).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [],
        model: undefined,
        externalDatasets: [
          expect.objectContaining({ _id: ext1 }),
          expect.objectContaining({ _id: ext2 })
        ],
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: rerank
      })
    );
  });
});
