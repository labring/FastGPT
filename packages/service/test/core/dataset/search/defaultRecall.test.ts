import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDomainDefaultConfig } from '@fastgpt/global/common/system/config/schema';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

import { DatasetSearchModeEnum, SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { serviceEnv } from '@fastgpt/service/env';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';

const mockGetVectors = vi.hoisted(() => vi.fn());
const mockRecallFromVectorStore = vi.hoisted(() => vi.fn());
const mockCreateLLMResponse = vi.hoisted(() => vi.fn());
const mockReRankRecall = vi.hoisted(() => vi.fn());
const mockListForbidIdsByDatasets = vi.hoisted(() => vi.fn());
const mockListIdAndDatasetByIds = vi.hoisted(() => vi.fn());
const mockFindRecallSourcesByIds = vi.hoisted(() => vi.fn());
const mockFindRecallItemsByVectorIds = vi.hoisted(() => vi.fn());
const mockSearchVectorFullTextDocs = vi.hoisted(() => vi.fn());
const mockFullTextRecallObserver = vi.hoisted(() => vi.fn());
const mockGetImageBase64 = vi.hoisted(() => vi.fn());
const mockCountPromptTokens = vi.hoisted(() => vi.fn(async (prompt: string) => prompt.length));
const mockCountPromptTokensBatch = vi.hoisted(() =>
  vi.fn(async (prompts: string[]) => prompts.map((prompt) => prompt.length))
);
const mockCreateS3DownloadAccessUrls = vi.hoisted(() =>
  vi.fn(async (params: Array<{ objectKey: string }>) =>
    params.map(({ objectKey }) => `https://files.test/${objectKey}`)
  )
);

const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;

const embeddingModel: EmbeddingModelDataType = {
  modelId: '507f1f77bcf86cd799439017',
  provider: 'openai',
  model: 'mock-embedding-model',
  name: 'Mock Embedding Model',
  type: ModelTypeEnum.embedding,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    defaultToken: 100,
    maxToken: 100,
    weight: 0,
    vision: false
  }
};

const vlmModel = {
  modelId: '507f1f77bcf86cd799439018',
  provider: 'openai',
  model: 'mock-vlm-model',
  name: 'Mock VLM Model',
  type: ModelTypeEnum.llm as const,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 128000,
    maxResponse: 4096,
    quoteMaxToken: 30000,
    vision: true
  }
};

vi.mock('@fastgpt/service/core/dataset/vectorData/service', () => ({
  getDatasetVectorSearchData: vi.fn(async () => undefined)
}));

vi.mock('@fastgpt/service/core/ai/embedding', () => ({
  getVectors: mockGetVectors
}));

vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({
  recallFromVectorStore: mockRecallFromVectorStore
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mockCreateLLMResponse
}));

// reRankSearchResults 会把 rerank 异常吞成 usingReRank:false，不 mock 就无法走到「重排生效」分支。
vi.mock('@fastgpt/service/core/ai/rerank', () => ({
  reRankRecall: mockReRankRecall
}));

vi.mock('@fastgpt/service/common/file/image/utils', () => ({
  getImageBase64: mockGetImageBase64,
  addEndpointToImageUrl: (text: string) => text
}));

vi.mock('@fastgpt/service/common/s3/accessLink', () => ({
  createS3DownloadAccessUrls: mockCreateS3DownloadAccessUrls
}));

// defaultRecall 的结果过滤只关心 token 数的相对大小，测试里用稳定 mock
// 隔离真实 worker 路径，避免单元测试依赖 app/pro 的 worker 构建产物。
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: mockCountPromptTokens,
  countPromptTokensBatch: mockCountPromptTokensBatch
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withCollectionMock = createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: {
      listForbidIdsByDatasets: mockListForbidIdsByDatasets,
      listIdAndDatasetByIds: mockListIdAndDatasetByIds,
      findRecallSourcesByIds: mockFindRecallSourcesByIds
    }
  });
  return createDalRepoContainerMock({
    actual: withCollectionMock,
    tokenName: 'DatasetDataRepository',
    overrides: {
      findRecallItemsByVectorIds: mockFindRecallItemsByVectorIds
    }
  });
});

vi.mock('@fastgpt/service/core/dataset/fullText/store', () => ({
  searchVectorFullTextDocs: mockSearchVectorFullTextDocs
}));

vi.mock('../../../../core/dataset/search/defaultRecall/fullTextRecall', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../../core/dataset/search/defaultRecall/fullTextRecall')
    >();
  return {
    ...actual,
    fullTextRecall: (params: Parameters<typeof actual.fullTextRecall>[0]) => {
      mockFullTextRecallObserver(params);
      return actual.fullTextRecall(params);
    }
  };
});

import { searchDatasetData } from '../../../../core/dataset/search/defaultRecall';
import { reRankSearchResults } from '../../../../core/dataset/search/defaultRecall/rerank';
import { filterSearchResultsByScore } from '../../../../core/dataset/search/defaultRecall/result';
import { fullTextRecall } from '../../../../core/dataset/search/defaultRecall/fullTextRecall';

afterEach(() => {
  getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
});

describe('default recall dataset search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig!.vector = getDomainDefaultConfig('vector');
    global.systemInstanceConfig!.feature.multipleDataToBase64 = originalMultipleDataToBase64;
    getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
    mockCountPromptTokensBatch.mockImplementation(async (prompts: string[]) =>
      prompts.map((prompt) => prompt.length)
    );
    mockCountPromptTokens.mockImplementation(async (prompt: string) => prompt.length);

    embeddingModel.config.vision = false;
    mockGetVectors.mockResolvedValue({
      tokens: 10,
      vectors: [
        [0.1, 0.2],
        [0.3, 0.4]
      ]
    });
    mockRecallFromVectorStore.mockResolvedValue({
      results: []
    });
    mockListForbidIdsByDatasets.mockResolvedValue([]);
    mockListIdAndDatasetByIds.mockResolvedValue([]);
    mockFindRecallSourcesByIds.mockResolvedValue([]);
    mockFindRecallItemsByVectorIds.mockResolvedValue([]);
    mockSearchVectorFullTextDocs.mockResolvedValue([]);
  });

  it.each([
    { configured: undefined, expected: 200 },
    { configured: 99, expected: 100 },
    { configured: 100, expected: 100 },
    { configured: 400, expected: 400 },
    { configured: 1000, expected: 1000 },
    { configured: 1001, expected: 1000 }
  ])('bounds HNSW search width once for all recall tasks: %j', async ({ configured, expected }) => {
    if (configured !== undefined) global.systemInstanceConfig!.vector.hnswEfSearch = configured;
    mockRecallFromVectorStore.mockImplementation(async () => {
      // 首个 query 执行后配置变化，本轮其他 query 仍需使用入口读取的同一份参数。
      global.systemInstanceConfig!.vector.hnswEfSearch = 800;
      return { results: [] };
    });

    await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['507f1f77bcf86cd799439012'],
      reRankQuery: 'first query',
      textQueries: ['first query', 'second query'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.mixedRecall,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockRecallFromVectorStore).toHaveBeenCalledTimes(2);
    expect(mockRecallFromVectorStore.mock.calls[0][0].limit).toBe(80);
    expect(mockRecallFromVectorStore.mock.calls.map(([props]) => props.hnswEfSearch)).toEqual([
      expected,
      expected
    ]);
  });

  it('applies topk before formatting without counting tokens, while token-only calls keep their budget', async () => {
    embeddingModel.config.vision = false;
    const data = Array.from({ length: 8 }, (_, index) => ({
      _id: String(index + 1).padStart(24, '0'),
      datasetId: '507f1f77bcf86cd799439011',
      collectionId: '507f1f77bcf86cd799439013',
      updateTime: new Date('2026-01-01'),
      q: `chunk ${index} ` + 'long content '.repeat(100),
      a: 'answer',
      chunkIndex: index,
      indexes: []
    }));
    mockSearchVectorFullTextDocs.mockResolvedValue(
      data.map((row, index) => ({
        data: row,
        dataId: row._id,
        collectionId: row.collectionId,
        score: 10 - index
      }))
    );
    mockFindRecallItemsByVectorIds.mockResolvedValue(data);
    mockFindRecallSourcesByIds.mockResolvedValue([
      { _id: '507f1f77bcf86cd799439013', name: 'Fixture' }
    ]);
    const props = {
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439012',
      model: embeddingModel,
      datasetIds: ['507f1f77bcf86cd799439011'],
      reRankQuery: 'question',
      textQueries: ['question'],
      limit: 1,
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      usingReRank: false
    };
    for (const topk of [1, 3, 100]) {
      const result = await searchDatasetData({ ...props, topk });
      expect(result.searchRes.map((row) => row.id)).toEqual(
        data.slice(0, topk).map((row) => row._id)
      );
      expect(mockCountPromptTokensBatch).not.toHaveBeenCalled();
    }
    const tokenResult = await searchDatasetData(props);
    expect(tokenResult.searchRes.map((row) => row.id)).toEqual([data[0]._id]);
    expect(mockCountPromptTokensBatch).toHaveBeenCalledOnce();
    mockSearchVectorFullTextDocs.mockResolvedValue([]);
    const empty = await searchDatasetData({ ...props, topk: 100 });
    expect(empty.searchRes).toEqual([]);
  });

  it('preserves separate zero and positive caption calls and ignores failed requests', async () => {
    mockCreateLLMResponse
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce({
        requestId: 'first',
        answerText: '',
        usage: { inputTokens: 0, outputTokens: 0 }
      })
      .mockResolvedValueOnce({
        requestId: 'second',
        answerText: 'car',
        usage: { inputTokens: 8, outputTokens: 2 }
      });
    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      vlmModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'text',
      textQueries: ['text'],
      imageQueries: ['a', 'b', 'c'].map((key) => 'data:image/png;base64,' + key),
      limit: 5000,
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      usingReRank: false
    });
    expect(result.embeddingUsages).toEqual([]);
    expect(result.imageCaptionResult).toMatchObject({
      inputTokens: 8,
      outputTokens: 2,
      calls: [
        { inputTokens: 0, outputTokens: 0 },
        { inputTokens: 8, outputTokens: 2 }
      ]
    });
  });
  it('should ignore failed image caption and continue dataset search', async () => {
    const userKey = { key: 'user-key', baseUrl: 'https://api.example.com/v1' };
    mockCreateLLMResponse.mockRejectedValueOnce(new Error('vlm failed')).mockResolvedValueOnce({
      requestId: 'req_image_caption_2',
      answerText: 'red handbag on a white table',
      usage: {
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheCreationTokens: 1,
        usedUserOpenAIKey: true
      }
    });

    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      vlmModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'black high heels',
      textQueries: ['black high heels'],
      imageQueries: ['data:image/png;base64,broken-image', 'data:image/png;base64,current-image'],
      userKey,
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(pushTrack.datasetSearch).not.toHaveBeenCalled();
    expect(result.imageCaptionResult).toEqual({
      calls: [{ inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, cacheCreationTokens: 1 }],
      model: 'mock-vlm-model',
      inputTokens: 3,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheCreationTokens: 1,
      requestIds: ['req_image_caption_2'],
      seconds: expect.any(Number),
      usedUserOpenAIKey: true,
      queries: ['red handbag on a white table']
    });
    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [
          {
            type: 'text',
            input: 'black high heels'
          },
          {
            type: 'text',
            input: 'red handbag on a white table'
          }
        ]
      })
    );
    expect(mockCreateLLMResponse.mock.calls[1][0].body.messages[0].content[0].image_url.url).toBe(
      'data:image/png;base64,current-image'
    );
    expect(mockCreateLLMResponse.mock.calls[1][0].userKey).toBe(userKey);
    expect(result.searchRes).toEqual([]);
  });

  it('should request text and image embeddings in one getVectors call', async () => {
    embeddingModel.config.vision = true;
    mockGetVectors.mockResolvedValueOnce({
      tokens: 12,
      vectors: [
        [0.1, 0.2],
        [0.3, 0.4]
      ]
    });

    await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'black high heels',
      textQueries: ['black high heels'],
      imageQueries: ['data:image/png;base64,current-image'],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [
          {
            type: 'text',
            input: 'black high heels'
          },
          {
            type: 'image',
            input: 'data:image/png;base64,current-image'
          }
        ]
      })
    );
    expect(mockGetImageBase64).not.toHaveBeenCalledWith('   ');
  });

  it('should skip blank embedding recall inputs while preserving valid task order', async () => {
    embeddingModel.config.vision = true;
    mockGetVectors.mockResolvedValueOnce({
      tokens: 12,
      vectors: [
        [0.1, 0.2],
        [0.3, 0.4]
      ]
    });

    await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'black high heels',
      textQueries: ['   ', ' black high heels '],
      imageQueries: ['   ', 'data:image/png;base64,current-image'],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [
          {
            type: 'text',
            input: 'black high heels'
          },
          {
            type: 'image',
            input: 'data:image/png;base64,current-image'
          }
        ]
      })
    );
  });

  it('should pass overlong text queries to centralized embedding fallback without creating extra queries', async () => {
    embeddingModel.config.vision = false;
    const smallEmbeddingModel = {
      ...embeddingModel,
      config: { ...embeddingModel.config, maxToken: 12 }
    };
    mockGetVectors.mockImplementationOnce(async ({ inputs }) => ({
      tokens: 10,
      vectors: inputs.map((_: unknown, index: number) => [index + 1])
    }));

    await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: smallEmbeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'abcdefghijklmnopqrstuvwxy',
      textQueries: ['abcdefghijklmnopqrstuvwxy'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [
          {
            type: 'text',
            input: 'abcdefghijklmnopqrstuvwxy'
          }
        ]
      })
    );
  });

  it('should ignore failed image embedding normalization and keep text recall', async () => {
    embeddingModel.config.vision = true;
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    global.systemInstanceConfig!.feature.multipleDataToBase64 = true;
    mockGetImageBase64.mockRejectedValueOnce(new Error('expired image'));
    mockGetVectors.mockResolvedValueOnce({
      tokens: 12,
      vectors: [
        [0.1, 0.2],
        [0.3, 0.4]
      ]
    });

    await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'black high heels',
      textQueries: ['black high heels'],
      imageQueries: [
        'https://file.fastgpt.io/temp/team-1/expired.png?token=mock',
        'data:image/png;base64,current-image'
      ],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockGetVectors).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [
          {
            type: 'text',
            input: 'black high heels'
          },
          {
            type: 'image',
            input: 'data:image/png;base64,current-image'
          }
        ]
      })
    );
  });

  it('should skip blank full-text queries before full-text store search', async () => {
    embeddingModel.config.vision = false;

    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: '',
      textQueries: ['   ', '\n'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      embeddingWeight: 0.5,
      usingReRank: false
    });

    expect(mockGetVectors).not.toHaveBeenCalled();
    expect(mockSearchVectorFullTextDocs).not.toHaveBeenCalled();
    expect(result.searchRes).toEqual([]);
  });

  it('should only batch-sign authorized dataset S3 keys from results that survive score filtering', async () => {
    embeddingModel.config.vision = false;
    mockGetVectors.mockResolvedValueOnce({
      tokens: 5,
      vectors: [[0.1, 0.2]]
    });
    mockRecallFromVectorStore.mockResolvedValueOnce({
      results: [
        { id: 'index-keep', collectionId: 'collection-1', score: 0.9 },
        { id: 'index-filtered', collectionId: 'collection-1', score: 0.1 }
      ]
    });
    mockFindRecallSourcesByIds.mockResolvedValue([{ _id: 'collection-1', name: 'Source' }]);
    // 命中结果同时内嵌本库 key 与外库 key：只有归属于召回 datasetIds 的 key 才签发短链。
    mockFindRecallItemsByVectorIds.mockResolvedValueOnce([
      {
        _id: 'data-keep',
        datasetId: 'dataset-1',
        collectionId: 'collection-1',
        updateTime: new Date('2026-01-01'),
        q: 'Keep ![image](dataset/dataset-1/keep.png) leak ![image](dataset/foreign-dataset/secret.png)',
        a: '',
        chunkIndex: 0,
        indexes: [{ dataId: 'index-keep' }]
      },
      {
        _id: 'data-filtered',
        datasetId: 'dataset-1',
        collectionId: 'collection-1',
        updateTime: new Date('2026-01-01'),
        q: 'Filtered ![image](dataset/dataset-1/filtered.png)',
        a: '',
        chunkIndex: 1,
        indexes: [{ dataId: 'index-filtered' }]
      }
    ]);

    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: 'team-1',
      model: embeddingModel,
      datasetIds: ['dataset-1'],
      reRankQuery: 'query',
      textQueries: ['query'],
      limit: 5000,
      similarity: 0.5,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false
    });

    expect(result.searchRes).toHaveLength(1);
    // 本库 key 被签发为短链，外库 key 保持原文本不替换
    expect(result.searchRes[0]?.q).toContain('https://files.test/dataset/dataset-1/keep.png');
    expect(result.searchRes[0]?.q).toContain('dataset/foreign-dataset/secret.png');
    // 被相似度过滤的候选不产生任何 alias 查询
    expect(mockCreateS3DownloadAccessUrls).toHaveBeenCalledTimes(1);
    expect(mockCreateS3DownloadAccessUrls.mock.calls[0][0].map((item) => item.objectKey)).toEqual([
      'dataset/dataset-1/keep.png'
    ]);
  });

  describe('retrievalResults 快照产出条件', () => {
    const rerankModel = {
      modelId: 'rerank-model',
      provider: 'openai',
      model: 'rerank-model',
      name: 'Rerank Model',
      type: ModelTypeEnum.rerank,
      scope: 'system' as const,
      isActive: true,
      config: {}
    };

    // 一条 text query 对应一个向量，向量召回返回两条候选，rerank 命中其中一条，
    // 制造「候选集 != 最终结果」的场景。
    const arrangeTwoCandidates = () => {
      embeddingModel.config.vision = false;
      mockGetVectors.mockResolvedValue({
        tokens: 5,
        vectors: [[0.1, 0.2]]
      });
      mockRecallFromVectorStore.mockResolvedValue({
        results: [
          { id: 'index-a', collectionId: 'collection-1', score: 0.9 },
          { id: 'index-b', collectionId: 'collection-1', score: 0.8 }
        ]
      });
      mockFindRecallSourcesByIds.mockResolvedValue([{ _id: 'collection-1', name: 'Source' }]);
      mockFindRecallItemsByVectorIds.mockResolvedValue([
        {
          _id: 'data-a',
          teamId: 'team-1',
          datasetId: 'dataset-1',
          collectionId: 'collection-1',
          updateTime: new Date('2026-01-01'),
          q: 'A',
          a: 'alpha',
          chunkIndex: 0,
          indexes: [{ dataId: 'index-a' }]
        },
        {
          _id: 'data-b',
          teamId: 'team-1',
          datasetId: 'dataset-1',
          collectionId: 'collection-1',
          updateTime: new Date('2026-01-01'),
          q: 'B',
          a: 'beta',
          chunkIndex: 1,
          indexes: [{ dataId: 'index-b' }]
        }
      ]);
      // rerank 只保留 data-a
      mockReRankRecall.mockResolvedValue({
        results: [{ id: 'data-a', score: 0.99 }],
        inputTokens: 7
      });
    };

    const runSearch = (params: Record<string, unknown> = {}) =>
      searchDatasetData({
        metadataFilterEnabled: false,
        histories: [],
        teamId: 'team-1',
        model: embeddingModel,
        datasetIds: ['dataset-1'],
        reRankQuery: 'query',
        textQueries: ['query'],
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 1,
        rerankModel: rerankModel as any,
        ...params
      });

    it.each([DatasetSearchModeEnum.mixedRecall, DatasetSearchModeEnum.fullTextRecall])(
      'propagates SQL full-text errors in %s mode',
      async (searchMode) => {
        arrangeTwoCandidates();
        const error = new Error('SQL full-text index is missing');
        mockSearchVectorFullTextDocs.mockRejectedValueOnce(error);

        await expect(runSearch({ searchMode })).rejects.toBe(error);
      }
    );

    const mutableServiceEnv = serviceEnv as {
      RETRIEVAL_RESULTS_LIMIT: number;
      DATASET_SYNONYM_ENABLED: boolean;
    };
    const originalLimit = mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT;
    const originalSynonymEnabled = mutableServiceEnv.DATASET_SYNONYM_ENABLED;
    afterEach(() => {
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = originalLimit;
      mutableServiceEnv.DATASET_SYNONYM_ENABLED = originalSynonymEnabled;
    });

    it('重排生效时产出重排前的召回快照，含被重排淘汰的候选，且同义词只装饰最终结果', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 20;
      mutableServiceEnv.DATASET_SYNONYM_ENABLED = true;

      const result = await runSearch({ usingReRank: true, rerankWeight: 1 });

      expect(result.usingReRank).toBe(true);
      expect(mockReRankRecall).toHaveBeenCalled();
      // quoteList / searchRes 是重排后的结果，只剩 data-a，且携带同义词装饰
      expect(result.searchRes.map((item) => item.id)).toEqual(['data-a']);
      expect(result.searchRes[0]?.synonymMappings).toEqual({});
      // 快照取自重排前的 textRecallResults，被重排淘汰的 data-b 仍在其中，且不携带同义词装饰
      expect(result.retrievalResults?.map((item) => item.id).sort()).toEqual(['data-a', 'data-b']);
      expect(result.retrievalResults?.every((item) => item.synonymMappings === undefined)).toBe(
        true
      );
    });

    it('为召回候选写入 retrievalRank，重排后最终结果仍可回溯召回位置', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 20;

      const result = await runSearch({ usingReRank: true, rerankWeight: 1 });

      // 快照顺序即重排前召回顺序，retrievalRank 从 0 起
      expect(result.retrievalResults?.map((item) => [item.id, item.retrievalRank])).toEqual([
        ['data-a', 0],
        ['data-b', 1]
      ]);
      // 重排淘汰 data-b，但保留的 data-a 仍能回溯到召回位置
      expect(result.searchRes.map((item) => [item.id, item.retrievalRank])).toEqual([
        ['data-a', 0]
      ]);
    });

    it('重排未生效时不产出候选集，避免占用内存又最终不用', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 20;

      const result = await runSearch({ usingReRank: false });

      expect(result.usingReRank).toBe(false);
      expect(result.retrievalResults).toBeUndefined();
      // 未开重排时没有多余开销：rerank 未被调用
      expect(mockReRankRecall).not.toHaveBeenCalled();
    });

    it('重排请求但 rerank 模型缺失时不产出候选集', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 20;

      const result = await runSearch({ usingReRank: true, rerankModel: undefined });

      // 无模型时 usingReRank 意图即为 false，不会走重排也不会产出快照
      expect(result.usingReRank).toBe(false);
      expect(result.retrievalResults).toBeUndefined();
      expect(mockReRankRecall).not.toHaveBeenCalled();
    });

    it('RETRIEVAL_RESULTS_LIMIT 为 0 时不产出候选集', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 0;

      const result = await runSearch({ usingReRank: true, rerankWeight: 1 });

      expect(result.usingReRank).toBe(true);
      expect(result.retrievalResults).toBeUndefined();
    });

    it('候选数超过上限时按上限截断', async () => {
      arrangeTwoCandidates();
      mutableServiceEnv.RETRIEVAL_RESULTS_LIMIT = 1;

      const result = await runSearch({ usingReRank: true, rerankWeight: 1 });

      expect(result.retrievalResults).toHaveLength(1);
    });

    it('searchDatasetData 将 stopSignal 透传给 getVectors 和 reRankRecall', async () => {
      arrangeTwoCandidates();
      const stopController = new AbortController();

      const result = await runSearch({
        usingReRank: true,
        rerankWeight: 1,
        stopSignal: stopController.signal
      });

      expect(result.usingReRank).toBe(true);
      expect(mockGetVectors).toHaveBeenCalledWith(
        expect.objectContaining({ signal: stopController.signal })
      );
      expect(mockReRankRecall).toHaveBeenCalledWith(
        expect.objectContaining({ signal: stopController.signal })
      );
    });
  });
});

describe('fullTextRecall engine dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchVectorFullTextDocs.mockReset().mockResolvedValue([]);
    mockListForbidIdsByDatasets.mockResolvedValue([]);
    mockListIdAndDatasetByIds.mockResolvedValue([]);
    mockFindRecallSourcesByIds.mockResolvedValue([]);
  });

  it('TC-13.1 native vector path hydrates from single-pass searchVectorFullTextDocs without re-querying MongoDatasetData', async () => {
    const doc = {
      _id: '68ad85a7463006c963799a05',
      datasetId: '68ad85a7463006c963799a05',
      collectionId: 'col1',
      updateTime: new Date('2026-01-01'),
      q: '苹果',
      a: '一种水果',
      imageId: 'img1',
      chunkIndex: 0,
      indexes: [{ dataId: 'idx1' }]
    };
    mockSearchVectorFullTextDocs.mockResolvedValue([
      { data: doc, dataId: doc._id, collectionId: 'col1', score: 2.5 }
    ]);
    mockFindRecallSourcesByIds.mockResolvedValue([{ _id: 'col1', name: 'Source' }]);

    const res = await fullTextRecall({
      teamId: '68ad85a7463006c963799a05',
      datasetIds: ['68ad85a7463006c963799a05'],
      queryGroups: [{ source: 'text', queries: ['苹果'] }],
      limit: 10,
      forbidCollectionIdList: []
    });

    expect(mockSearchVectorFullTextDocs).toHaveBeenCalledOnce();
    expect(mockFindRecallItemsByVectorIds).not.toHaveBeenCalled();
    expect(res.textFullTextRecallResults[0].id).toBe('68ad85a7463006c963799a05');
    expect(res.textFullTextRecallResults[0].score).toEqual([
      { type: SearchScoreTypeEnum.fullText, value: 2.5, index: 0 }
    ]);
  });

  it('TC-13.2 groups imageCaption recall items by dataId across unified vector providers (including milvus)', async () => {
    const doc = {
      _id: '68ad85a7463006c963799a05',
      datasetId: 'd',
      collectionId: 'col1',
      updateTime: new Date('2026-01-01'),
      q: '苹果',
      a: '一种水果',
      imageId: 'img1',
      chunkIndex: 0,
      indexes: [{ dataId: 'idx1' }]
    };
    mockSearchVectorFullTextDocs.mockResolvedValue([
      { data: doc, dataId: doc._id, collectionId: 'col1', score: 0.9 }
    ]);
    mockFindRecallSourcesByIds.mockResolvedValue([{ _id: 'col1', name: 'Source' }]);

    const res = await fullTextRecall({
      teamId: 't',
      datasetIds: ['d'],
      queryGroups: [{ source: 'imageCaption', queries: ['图片描述'] }],
      limit: 10,
      forbidCollectionIdList: []
    });

    expect(mockSearchVectorFullTextDocs).toHaveBeenCalledTimes(1);
    expect(res.imageCaptionFullTextRecallResults[0].id).toBe('68ad85a7463006c963799a05');
  });
});

describe('reRankSearchResults rerank candidate limit', () => {
  const rerankModel = {
    modelId: 'rerank-model',
    provider: 'openai',
    model: 'rerank-model',
    name: 'Rerank Model',
    type: ModelTypeEnum.rerank,
    scope: 'system' as const,
    isActive: true,
    config: {}
  } as any;

  const candidates = Array.from({ length: 150 }, (_, index) => ({
    id: `data-${index}`,
    datasetId: 'dataset-1',
    collectionId: 'collection-1',
    q: `Q${index}`,
    a: `A${index}`,
    chunkIndex: index,
    updateTime: new Date('2026-01-01'),
    score: []
  }));

  const run = (rerankCandidateNum?: number, textRecallResults = candidates) =>
    reRankSearchResults({
      usingReRank: true,
      textRecallResults: textRecallResults as any,
      rerankModel,
      query: 'query',
      rerankWeight: 1,
      rerankCandidateNum,
      teamId: 'team-1'
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockReRankRecall.mockResolvedValue({
      results: candidates.map((item) => ({ id: item.id, score: 0.9 })),
      inputTokens: 1
    });
  });

  it('只把融合列表按顺序的前 N 条送入重排', async () => {
    await run(20);

    expect(mockReRankRecall.mock.calls[0][0].documents.map((item: any) => item.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `data-${index}`)
    );
  });

  it('召回少于限制时全部送入重排', async () => {
    await run(100, candidates.slice(0, 80));

    expect(mockReRankRecall.mock.calls[0][0].documents).toHaveLength(80);
  });

  it('缺省时按默认 100 截断超过 100 的召回', async () => {
    await run();

    expect(mockReRankRecall.mock.calls[0][0].documents).toHaveLength(100);
  });

  it.each([0, 9, 101, 55.7, Number.NaN])('非法候选数 %s 按默认 100 执行重排', async (value) => {
    await run(value);
    expect(mockReRankRecall.mock.calls[0][0].documents).toHaveLength(100);
  });

  it('重排权重小于 1 时，超出候选数的召回不进入融合结果，不能绕过重排分数过滤', async () => {
    mockReRankRecall.mockResolvedValue({
      results: candidates.slice(0, 20).map((item) => ({ id: item.id, score: 0.1 })),
      inputTokens: 1
    });

    const { results } = await reRankSearchResults({
      usingReRank: true,
      textRecallResults: candidates.slice(0, 30) as any,
      rerankModel,
      query: 'query',
      rerankWeight: 0.5,
      rerankCandidateNum: 20,
      teamId: 'team-1'
    });

    // 20 条重排结果都低于阈值，没有候选应该通过相似度过滤
    expect(
      filterSearchResultsByScore({
        data: results,
        usingReRank: true,
        searchMode: DatasetSearchModeEnum.mixedRecall,
        similarity: 0.4
      }).results.map((item) => item.id)
    ).toEqual([]);
    expect(results.map((item) => item.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `data-${index}`)
    );
  });

  it('已中止时不触发重排请求直接退回召回列表', async () => {
    const stopController = new AbortController();
    stopController.abort();

    const result = await reRankSearchResults({
      usingReRank: true,
      textRecallResults: candidates.slice(0, 5) as any,
      rerankModel,
      query: 'query',
      rerankWeight: 0.5,
      teamId: 'team-1',
      stopSignal: stopController.signal
    });

    expect(result).toEqual({
      results: candidates.slice(0, 5),
      inputTokens: 0,
      usingReRank: false
    });
    expect(mockReRankRecall).not.toHaveBeenCalled();
  });

  it('recalls multiple embedding model groups in parallel, merges via RRF, reranks, and returns per-model embeddingUsages', async () => {
    const embeddingModel2: EmbeddingModelDataType = {
      ...embeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'mock-embedding-model-2',
      name: 'Mock Embedding Model 2'
    };

    mockGetVectors.mockImplementation(async ({ model }: { model: EmbeddingModelDataType }) => ({
      tokens: model.modelId === embeddingModel.modelId ? 11 : 17,
      vectors: [model.modelId === embeddingModel.modelId ? [1, 0] : [0, 1]]
    }));
    mockRecallFromVectorStore.mockImplementation(
      async ({ datasetIds }: { datasetIds: string[] }) =>
        datasetIds.includes('ds-a')
          ? { results: [{ id: 'vec-a', collectionId: 'col-a', score: 0.2 }] }
          : { results: [{ id: 'vec-b', collectionId: 'col-b', score: 0.9 }] }
    );
    mockFindRecallItemsByVectorIds.mockImplementation(
      async ({ datasetIds }: { datasetIds: string[] }) =>
        datasetIds.includes('ds-a')
          ? [
              {
                _id: 'data-a',
                teamId: '507f1f77bcf86cd799439011',
                datasetId: 'ds-a',
                collectionId: 'col-a',
                q: 'chunk from model A',
                a: '',
                indexes: [{ dataId: 'vec-a' }]
              }
            ]
          : [
              {
                _id: 'data-b',
                teamId: '507f1f77bcf86cd799439011',
                datasetId: 'ds-b',
                collectionId: 'col-b',
                q: 'chunk from model B',
                a: '',
                indexes: [{ dataId: 'vec-b' }]
              }
            ]
    );
    mockFindRecallSourcesByIds.mockImplementation(async ({ ids }: { ids: string[] }) =>
      ids.map((id) => ({ _id: id, name: `${id}.txt` }))
    );
    mockSearchVectorFullTextDocs.mockResolvedValue([]);
    mockReRankRecall.mockResolvedValue({
      results: [
        { id: 'data-a', score: 0.85 },
        { id: 'data-b', score: 0.4 }
      ],
      inputTokens: 19
    });

    // 1. 跨模型 + 自动重排（embedding 模式）：2A 规则一律跳过原向量余弦 similarity 阈值过滤，按重排分排序保留全部候选
    const rerankedResult = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: 'multi embedding query',
      textQueries: ['multi embedding query'],
      imageQueries: [],
      limit: 5000,
      similarity: 0.5,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      isAutoReRank: true,
      rerankModel,
      rerankWeight: 1
    });

    expect(mockGetVectors).toHaveBeenCalledTimes(2);
    expect(rerankedResult.embeddingTokens).toBe(28);
    expect(rerankedResult.embeddingUsages).toEqual([
      { model: embeddingModel, inputTokens: 11 },
      { model: embeddingModel2, inputTokens: 17 }
    ]);
    expect(rerankedResult.usingReRank).toBe(true);
    expect(rerankedResult.usingSimilarityFilter).toBe(false);
    expect(rerankedResult.reRankInputTokens).toBe(19);
    expect(rerankedResult.searchRes.map((item) => item.id)).toEqual(['data-a', 'data-b']);

    // 2. 跨模型 + 自动重排（mixedRecall 模式）：同样跳过 similarity 阈值过滤并保留重排顺序
    const mixedAutoRerankResult = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: 'multi embedding query',
      textQueries: ['multi embedding query'],
      imageQueries: [],
      limit: 5000,
      similarity: 0.99,
      searchMode: DatasetSearchModeEnum.mixedRecall,
      usingReRank: true,
      isAutoReRank: true,
      rerankModel,
      rerankWeight: 1
    });

    expect(mixedAutoRerankResult.usingReRank).toBe(true);
    expect(mixedAutoRerankResult.usingSimilarityFilter).toBe(false);
    expect(mixedAutoRerankResult.reRankInputTokens).toBe(19);
    expect(mixedAutoRerankResult.searchRes.map((item) => item.id)).toEqual(['data-a', 'data-b']);

    // 3. 跨模型 + 用户显式开启重排（mixedRecall / embedding 模式）：按 Rerank 分数执行 similarity 阈值过滤
    const mixedExplicitRerankResult = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: 'multi embedding query',
      textQueries: ['multi embedding query'],
      imageQueries: [],
      limit: 5000,
      similarity: 0.5,
      searchMode: DatasetSearchModeEnum.mixedRecall,
      usingReRank: true,
      isAutoReRank: false,
      rerankModel,
      rerankWeight: 0.5
    });

    expect(mixedExplicitRerankResult.usingReRank).toBe(true);
    expect(mixedExplicitRerankResult.usingSimilarityFilter).toBe(true);
    expect(mixedExplicitRerankResult.searchRes.map((item) => item.id)).toEqual(['data-a']);

    // 4. 跨模型 + 重排服务失败（有文本候选）：必须向上传播错误，禁止静默降级为未重排结果
    mockReRankRecall.mockRejectedValueOnce(new Error('rerank provider timeout'));
    await expect(
      searchDatasetData({
        metadataFilterEnabled: false,
        histories: [],
        teamId: '507f1f77bcf86cd799439011',
        model: embeddingModel,
        datasetIds: ['ds-a', 'ds-b'],
        datasetModels: [
          { datasetId: 'ds-a', model: embeddingModel },
          { datasetId: 'ds-b', model: embeddingModel2 }
        ],
        reRankQuery: 'multi embedding query',
        textQueries: ['multi embedding query'],
        imageQueries: [],
        limit: 5000,
        similarity: 0.8,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        isAutoReRank: false,
        rerankModel,
        rerankWeight: 0.5
      })
    ).rejects.toThrow('rerank provider timeout');

    // 5. 跨模型 + 缺少重排模型或显式关闭重排（有文本查询）：在召回前直接拒绝
    await expect(
      searchDatasetData({
        metadataFilterEnabled: false,
        histories: [],
        teamId: '507f1f77bcf86cd799439011',
        model: embeddingModel,
        datasetIds: ['ds-a', 'ds-b'],
        datasetModels: [
          { datasetId: 'ds-a', model: embeddingModel },
          { datasetId: 'ds-b', model: embeddingModel2 }
        ],
        reRankQuery: 'multi embedding query',
        textQueries: ['multi embedding query'],
        imageQueries: [],
        limit: 5000,
        similarity: 0.8,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        isAutoReRank: false,
        rerankModel: undefined,
        rerankWeight: 0.5
      })
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });

    // 6. 单模型重排失败：保持原有降级语义不变（零回归）
    mockReRankRecall.mockRejectedValueOnce(new Error('single model rerank timeout'));
    const singleModelFallback = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a'],
      reRankQuery: 'single embedding query',
      textQueries: ['single embedding query'],
      imageQueries: [],
      limit: 5000,
      similarity: 0.1,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      isAutoReRank: false,
      rerankModel,
      rerankWeight: 0.5
    });
    expect(singleModelFallback.usingReRank).toBe(false);
    expect(singleModelFallback.searchRes.map((item) => item.id)).toEqual(['data-a']);
  });

  it('filterSearchResultsByScore skips similarity for all auto-rerank modes and only filters explicit rerank or single-group embedding', () => {
    const createSampleItem = (
      id: string,
      value: number,
      index: number
    ): SearchDataResponseItemType => ({
      id,
      updateTime: new Date('2026-01-01'),
      q: id,
      a: '',
      chunkIndex: index,
      datasetId: 'ds-1',
      collectionId: 'col-1',
      sourceName: 'doc.txt',
      score: [{ type: SearchScoreTypeEnum.reRank, value, index }]
    });
    const sampleData: SearchDataResponseItemType[] = [
      createSampleItem('high', 0.8, 0),
      createSampleItem('low', 0.2, 1)
    ];

    expect(
      filterSearchResultsByScore({
        data: sampleData,
        usingReRank: true,
        isAutoReRank: true,
        searchMode: DatasetSearchModeEnum.mixedRecall,
        similarity: 0.99
      })
    ).toEqual({
      results: sampleData,
      usingSimilarityFilter: false
    });

    expect(
      filterSearchResultsByScore({
        data: sampleData,
        usingReRank: true,
        isAutoReRank: true,
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.5
      })
    ).toEqual({
      results: sampleData,
      usingSimilarityFilter: false
    });

    expect(
      filterSearchResultsByScore({
        data: sampleData,
        usingReRank: true,
        isAutoReRank: false,
        searchMode: DatasetSearchModeEnum.mixedRecall,
        similarity: 0.5
      })
    ).toEqual({
      results: [sampleData[0]],
      usingSimilarityFilter: true
    });

    expect(
      filterSearchResultsByScore({
        data: sampleData,
        usingReRank: true,
        isAutoReRank: false,
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.5
      })
    ).toEqual({
      results: [sampleData[0]],
      usingSimilarityFilter: true
    });
  });

  it('4A: shares single collection filter and single global fullTextRecall in multi-model mixedRecall and applies embeddingWeight', async () => {
    const embeddingModel2: EmbeddingModelDataType = {
      ...embeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'mock-embedding-model-2',
      name: 'Mock Embedding Model 2'
    };

    mockGetVectors.mockImplementation(async ({ model }: { model: EmbeddingModelDataType }) => ({
      tokens: model.modelId === embeddingModel.modelId ? 5 : 7,
      vectors: [[0.1, 0.2]]
    }));
    mockRecallFromVectorStore.mockImplementation(
      async ({ datasetIds }: { datasetIds: string[] }) =>
        datasetIds.includes('ds-a')
          ? { results: [{ id: 'vec-a', collectionId: 'col-a', score: 0.9 }] }
          : { results: [{ id: 'vec-b', collectionId: 'col-b', score: 0.85 }] }
    );
    mockFindRecallItemsByVectorIds.mockImplementation(
      async ({ datasetIds }: { datasetIds: string[] }) =>
        datasetIds.includes('ds-a')
          ? [
              {
                _id: 'data-a',
                teamId: '507f1f77bcf86cd799439011',
                datasetId: 'ds-a',
                collectionId: 'col-a',
                q: 'vector hit A',
                a: '',
                indexes: [{ dataId: 'vec-a' }]
              }
            ]
          : [
              {
                _id: 'data-b',
                teamId: '507f1f77bcf86cd799439011',
                datasetId: 'ds-b',
                collectionId: 'col-b',
                q: 'vector hit B',
                a: '',
                indexes: [{ dataId: 'vec-b' }]
              }
            ]
    );
    mockFindRecallSourcesByIds.mockImplementation(async ({ ids }: { ids: string[] }) =>
      ids.map((id) => ({ _id: id, name: `${id}.txt` }))
    );
    mockSearchVectorFullTextDocs.mockResolvedValue([
      {
        data: {
          _id: 'data-ft',
          teamId: '507f1f77bcf86cd799439011',
          datasetId: 'ds-b',
          collectionId: 'col-b',
          q: 'exact fulltext hit',
          a: '',
          indexes: []
        },
        dataId: 'data-ft',
        collectionId: 'col-b',
        score: 9.5
      }
    ]);

    // embeddingWeight = 0.2 -> fullTextWeight = 0.8，全文首位结果应以更高权重排在送入重排序列的第一位
    let rerankInputOrder: string[] = [];
    mockReRankRecall.mockImplementationOnce(
      async ({ documents }: { documents: Array<{ id: string }> }) => {
        rerankInputOrder = documents.map((doc) => doc.id);
        return {
          results: documents.map((doc, idx) => ({ id: doc.id, score: 1 - idx * 0.1 })),
          inputTokens: 12
        };
      }
    );
    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: 'exact keyword',
      textQueries: ['exact keyword'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.mixedRecall,
      embeddingWeight: 0.2,
      usingReRank: true,
      isAutoReRank: true,
      rerankModel,
      rerankWeight: 1
    });

    // 集合禁用查询与全文检索在多模型分组外各自仅执行 1 次
    expect(mockListForbidIdsByDatasets).toHaveBeenCalledTimes(1);
    expect(mockSearchVectorFullTextDocs).toHaveBeenCalledTimes(1);
    expect(mockSearchVectorFullTextDocs).toHaveBeenCalledWith(
      expect.objectContaining({ datasetIds: ['ds-a', 'ds-b'] })
    );
    expect(mockGetVectors).toHaveBeenCalledTimes(2);
    expect(rerankInputOrder).toEqual(['data-ft', 'data-a', 'data-b']);
    expect(result.searchRes[0]?.id).toBe('data-ft');
    expect(result.searchRes.map((item) => item.id)).toEqual(['data-ft', 'data-a', 'data-b']);
  });

  it('P2: short-circuits model groups with no readable collections and avoids redundant embedding calls', async () => {
    const embeddingModel2: EmbeddingModelDataType = {
      ...embeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'mock-embedding-model-2',
      name: 'Mock Embedding Model 2'
    };

    mockListIdAndDatasetByIds.mockResolvedValueOnce([{ _id: 'col-a-only', datasetId: 'ds-a' }]);
    mockGetVectors.mockResolvedValue({ tokens: 9, vectors: [[0.5, 0.5]] });
    mockRecallFromVectorStore.mockResolvedValue({
      results: [{ id: 'vec-a', collectionId: 'col-a-only', score: 0.9 }]
    });
    mockFindRecallItemsByVectorIds.mockResolvedValue([
      {
        _id: 'data-a',
        teamId: '507f1f77bcf86cd799439011',
        datasetId: 'ds-a',
        collectionId: 'col-a-only',
        q: 'readable A',
        a: '',
        indexes: [{ dataId: 'vec-a' }]
      }
    ]);
    mockFindRecallSourcesByIds.mockResolvedValue([{ _id: 'col-a-only', name: 'A.txt' }]);

    mockReRankRecall.mockResolvedValueOnce({
      results: [{ id: 'data-a', score: 0.9 }],
      inputTokens: 5
    });
    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      readableCollectionIdList: ['col-a-only'],
      reRankQuery: 'query',
      textQueries: ['query'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      isAutoReRank: true,
      rerankModel,
      rerankWeight: 1
    });

    // 仅 ds-a 所属分组执行向量化，ds-b 分组因无可读集合提前短路，不触发第 2 次 getVectors
    expect(mockGetVectors).toHaveBeenCalledTimes(1);
    expect(mockGetVectors).toHaveBeenCalledWith(expect.objectContaining({ model: embeddingModel }));
    expect(result.embeddingUsages).toEqual([{ model: embeddingModel, inputTokens: 9 }]);
    expect(result.searchRes.map((item) => item.id)).toEqual(['data-a']);
  });

  it('P2: invokes VLM image caption only once for pure-image multi-embedding search', async () => {
    const embeddingModel2: EmbeddingModelDataType = {
      ...embeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'mock-embedding-model-2',
      name: 'Mock Embedding Model 2'
    };

    mockCreateLLMResponse.mockResolvedValueOnce({
      requestId: 'req_vlm_once',
      answerText: 'blue ceramic mug',
      usage: { inputTokens: 10, outputTokens: 5, usedUserOpenAIKey: false }
    });
    mockGetVectors.mockResolvedValue({ tokens: 6, vectors: [[0.1, 0.2]] });
    mockRecallFromVectorStore.mockResolvedValue({ results: [] });

    const result = await searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      vlmModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: '',
      textQueries: [],
      imageQueries: ['data:image/png;base64,mug-image'],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false
    });

    expect(mockCreateLLMResponse).toHaveBeenCalledTimes(1);
    expect(mockGetVectors).toHaveBeenCalledTimes(2);
    expect(result.imageCaptionResult?.queries).toEqual(['blue ceramic mug']);
  });

  it('aborts fullTextRecall immediately on first vector-group failure before sibling vector settles and preserves the first error', async () => {
    const embeddingModel2: EmbeddingModelDataType = {
      ...embeddingModel,
      modelId: '507f1f77bcf86cd799439099',
      model: 'mock-embedding-model-2',
      name: 'Mock Embedding Model 2'
    };

    const vectorAError = new Error('vector group A failed first');
    const fullTextSecondError = new Error('fullText failed second');

    let rejectVectorA!: (error: Error) => void;
    let releaseVectorB!: () => void;
    let rejectFullText!: (error: Error) => void;
    let vectorBSignal: AbortSignal | undefined;
    let fullTextSignal: AbortSignal | undefined;

    mockFullTextRecallObserver.mockImplementationOnce((params: { stopSignal?: AbortSignal }) => {
      fullTextSignal = params.stopSignal;
    });

    mockGetVectors.mockImplementation(
      ({ model, signal }: { model: EmbeddingModelDataType; signal?: AbortSignal }) => {
        if (model.modelId === embeddingModel.modelId) {
          return new Promise((_, reject) => {
            rejectVectorA = reject;
          });
        }
        vectorBSignal = signal;
        return new Promise((resolve) => {
          releaseVectorB = () => resolve({ tokens: 0, vectors: [] });
        });
      }
    );
    mockSearchVectorFullTextDocs.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFullText = reject;
        })
    );

    const searchPromise = searchDatasetData({
      metadataFilterEnabled: false,
      histories: [],
      teamId: '507f1f77bcf86cd799439011',
      model: embeddingModel,
      datasetIds: ['ds-a', 'ds-b'],
      datasetModels: [
        { datasetId: 'ds-a', model: embeddingModel },
        { datasetId: 'ds-b', model: embeddingModel2 }
      ],
      reRankQuery: 'interleaved fail-fast',
      textQueries: ['interleaved fail-fast'],
      imageQueries: [],
      limit: 5000,
      searchMode: DatasetSearchModeEnum.mixedRecall,
      embeddingWeight: 0.5,
      usingReRank: true,
      isAutoReRank: true,
      rerankModel,
      rerankWeight: 1
    });

    // 等待向量 A、向量 B 与全局全文三个分支全部进入在途态
    await vi.waitFor(() => {
      expect(rejectVectorA).toBeTypeOf('function');
      expect(releaseVectorB).toBeTypeOf('function');
      expect(rejectFullText).toBeTypeOf('function');
      expect(fullTextSignal).toBeDefined();
      expect(vectorBSignal).toBeDefined();
    });
    expect(fullTextSignal?.aborted).toBe(false);
    expect(vectorBSignal?.aborted).toBe(false);

    // 1. 向量 A 先失败，向量 B 保持挂起未退出 -> fullTextRecall 与向量 B 的 stopSignal 均必须已立即 aborted
    rejectVectorA(vectorAError);
    await vi.waitFor(() => {
      expect(fullTextSignal?.aborted).toBe(true);
      expect(vectorBSignal?.aborted).toBe(true);
    });

    // 2. 在向量 B 仍挂起期间，让 fullTextRecall 抛出第二个错误
    rejectFullText(fullTextSecondError);
    await Promise.resolve();

    // 3. 释放向量 B 后，调用方必须收到向量 A 的首个错误，而非全文的第二个错误
    releaseVectorB();
    await expect(searchPromise).rejects.toBe(vectorAError);
  });
});
