import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import {
  DatasetSearchModeEnum,
  DatasetTypeEnum,
  SearchScoreTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { datasetSearchResultConcat } from '@fastgpt/global/core/dataset/search/utils';

const mocks = vi.hoisted(() => ({
  getExternalDatasetPluginDetail: vi.fn(),
  searchExternalDatasetPlugin: vi.fn(),
  decryptSecret: vi.fn((cipher: string) => cipher.replace(/^enc:/, '')),
  countPromptTokens: vi.fn(async (text: string) => text.trim().length),
  countPromptTokensBatch: vi.fn(async (texts: string[]) => texts.map((text) => text.trim().length)),
  queryExtension: vi.fn(),
  getVectors: vi.fn(),
  getDatasetVectorSearchData: vi.fn(),
  recallFromVectorStore: vi.fn(),
  getForbidCollectionIdList: vi.fn(),
  filterCollectionByMetadata: vi.fn(),
  getImageCaptionQueries: vi.fn(),
  postRerank: vi.fn(),
  getVectorCount: vi.fn(async () => 0),
  attachSynonymMappingsToSearchResults: vi.fn(
    async ({ results }: { results: unknown[] }) => results
  ),
  formatDatasetDataValues: vi.fn(async (items: unknown[]) => items),
  standardizeDatasetSearchQueries: vi.fn(async ({ queries }: { queries: string[] }) => queries)
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail,
  searchExternalDatasetPlugin: mocks.searchExternalDatasetPlugin
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  decryptSecret: mocks.decryptSecret
}));

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: mocks.countPromptTokens,
  countPromptTokensBatch: mocks.countPromptTokensBatch
}));

vi.mock('@fastgpt/service/core/ai/functions/queryExtension', () => ({
  queryExtension: mocks.queryExtension
}));

vi.mock('@fastgpt/service/common/vectorDB/controller', () => ({
  getVectorCount: mocks.getVectorCount,
  recallFromVectorStore: mocks.recallFromVectorStore
}));

vi.mock('@fastgpt/service/core/ai/embedding', () => ({
  getVectors: mocks.getVectors
}));

vi.mock('@fastgpt/service/core/dataset/vectorData/service', () => ({
  getDatasetVectorSearchData: mocks.getDatasetVectorSearchData
}));

vi.mock('@fastgpt/service/core/dataset/search/filter/collectionFilter', () => ({
  getForbidCollectionIdList: mocks.getForbidCollectionIdList,
  filterCollectionByMetadata: mocks.filterCollectionByMetadata
}));

vi.mock('@fastgpt/service/core/dataset/search/defaultRecall/imageCaption', () => ({
  getImageCaptionQueries: mocks.getImageCaptionQueries
}));

// 仅替换上游请求，保留分批、同义词汇总和检索计费链路。
vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/config')>()),
  getModelRequestClient: () => ({ post: mocks.postRerank })
}));

vi.mock('@fastgpt/service/core/dataset/synonym/searchResult', () => ({
  attachSynonymMappingsToSearchResults: mocks.attachSynonymMappingsToSearchResults
}));

vi.mock('@fastgpt/service/core/dataset/data/controller', () => ({
  formatDatasetDataValues: mocks.formatDatasetDataValues
}));

vi.mock('@fastgpt/service/core/dataset/synonym/service', () => ({
  isDatasetSynonymEnabled: () => false,
  getDatasetSynonymRuntimeConfig: vi.fn()
}));

import { defaultSearchDatasetData } from '@fastgpt/service/core/dataset/search';
import { search as searchDatasetsOrchestrator } from '@fastgpt/service/core/dataset/search/service';
import { createDatasetSearchUsageCollector } from '@fastgpt/service/core/dataset/search/usage';
import { DatasetSearchParamsSchema } from '@fastgpt/global/core/dataset/search/type';
import { buildExternalDatasetTargetFingerprint } from '@fastgpt/service/core/dataset/externalDataset/config';
import { normalizeExternalDatasetChunks } from '@fastgpt/service/core/dataset/search/externalChunks';
import {
  filterExternalSearchDatasets,
  filterNativeSearchDatasets,
  prepareExternalDatasetSearchTargets,
  recallPreparedExternalDatasets,
  truncateExternalChunksByTokenLimit
} from '@fastgpt/service/core/dataset/search/externalDataset';

const teamId = '507f1f77bcf86cd799439001';
const nativeDatasetId = '507f1f77bcf86cd799439011';
const externalDatasetId = '507f1f77bcf86cd799439099';

const baseDataset = {
  _id: externalDatasetId,
  teamId,
  name: 'Dify KB',
  type: DatasetTypeEnum.externalDataset,
  externalDatasetConfig: {
    pluginId: 'dify',
    source: 'system',
    remoteDatasetId: 'remote-ds-1',
    remoteDatasetName: 'Remote Docs',
    secrets: {
      baseUrl: 'https://dify.example.com',
      apiKey: { secret: 'enc:sk-live-key' }
    }
  }
};

const basePluginDetail = {
  pluginId: 'dify',
  type: 'externalDataset',
  version: '1.0.0',
  supportedEvents: ['search', 'validate', 'listDatasets', 'getDocument'],
  secretSchema: {
    type: 'object',
    required: ['baseUrl', 'apiKey'],
    properties: {
      baseUrl: { type: 'string' },
      apiKey: { type: 'string', isSecret: true }
    }
  },
  inputSchema: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string' },
      topK: { type: 'number' },
      scoreThreshold: { type: 'number' }
    }
  }
};

const filterPlugin = {
  ...basePluginDetail,
  inputSchema: {
    type: 'object',
    required: ['query'],
    properties: { query: { type: 'string' }, filter: { type: 'object' } }
  }
};

const extensionModel: LLMModelDataType = {
  modelId: 'ext-model-id',
  provider: 'openai',
  model: 'gpt-4o-mini',
  name: 'gpt-4o-mini',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 8192,
    maxResponse: 4096,
    quoteMaxToken: 4096
  }
};

const embeddingModel: EmbeddingModelDataType = {
  modelId: 'embed-model-1',
  provider: 'openai',
  model: 'text-embedding-3-small',
  name: 'text-embedding-3-small',
  type: ModelTypeEnum.embedding,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    defaultToken: 512,
    maxToken: 8192,
    weight: 100
  }
};

const rerankModel = {
  modelId: 'rerank-model-1',
  provider: 'cohere',
  model: 'rerank-v3',
  name: 'rerank-v3',
  type: ModelTypeEnum.rerank as const,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {}
};

describe('externalDataset search production orchestration', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.decryptSecret.mockImplementation((cipher: string) => cipher.replace(/^enc:/, ''));
    mocks.getExternalDatasetPluginDetail.mockResolvedValue(basePluginDetail);
    mocks.countPromptTokens.mockImplementation(async (text: string) => text.trim().length);
    mocks.countPromptTokensBatch.mockImplementation(async (texts: string[]) =>
      texts.map((text) => text.trim().length)
    );
    mocks.getVectorCount.mockResolvedValue(0);
    mocks.attachSynonymMappingsToSearchResults.mockImplementation(
      async ({ results }: { results: unknown[] }) => results
    );
    mocks.formatDatasetDataValues.mockImplementation(async (items: unknown[]) => items);
    mocks.getImageCaptionQueries.mockResolvedValue({
      queries: [],
      inputTokens: 0,
      outputTokens: 0,
      requestIds: [],
      seconds: 0,
      usedUserOpenAIKey: false
    });
    mocks.getForbidCollectionIdList.mockResolvedValue([]);
    mocks.filterCollectionByMetadata.mockResolvedValue(undefined);
    mocks.getVectors.mockResolvedValue({
      tokens: 37,
      vectors: [[0.1, 0.2]]
    });
    mocks.getDatasetVectorSearchData.mockResolvedValue({
      datasetVectorCountMap: new Map(),
      rebuildingDatasetIds: new Set()
    });
    mocks.recallFromVectorStore.mockResolvedValue({ results: [] });
    mocks.postRerank.mockImplementation(async (_url, { documents }: { documents: string[] }) => ({
      data: {
        results: documents.map((_, index) => ({ index, relevance_score: 0.9 })),
        meta: { tokens: { input_tokens: 12 } }
      }
    }));
  });

  it('partitions native and external datasets and recalls multiple external datasets in parallel', async () => {
    const nativeDataset = { _id: nativeDatasetId, type: DatasetTypeEnum.dataset };
    const secondExternalDataset = {
      ...baseDataset,
      _id: '507f1f77bcf86cd799439098',
      name: 'RAGFlow KB',
      externalDatasetConfig: {
        ...baseDataset.externalDatasetConfig,
        pluginId: 'ragflow',
        remoteDatasetId: 'remote-ds-2'
      }
    };

    expect(filterNativeSearchDatasets([nativeDataset, baseDataset, secondExternalDataset])).toEqual(
      [nativeDataset]
    );
    expect(
      filterExternalSearchDatasets([nativeDataset, baseDataset, secondExternalDataset])
    ).toEqual([baseDataset, secondExternalDataset]);

    mocks.searchExternalDatasetPlugin.mockImplementation(async ({ pluginId }) => ({
      chunks: [
        {
          id: 'shared-chunk-1',
          content: `content from ${pluginId}`,
          sourceName: `${pluginId}.md`,
          score: 0.8
        }
      ]
    }));

    const prepared = await prepareExternalDatasetSearchTargets({
      datasets: [baseDataset, secondExternalDataset],
      textQueries: ['hello']
    });
    expect(prepared[0].targetFingerprint).toMatch(/^v1:[a-f0-9]{32}$/);
    expect(prepared[0].targetFingerprint).not.toBe(prepared[1].targetFingerprint);

    const recalled = await recallPreparedExternalDatasets({
      targets: prepared,
      teamId,
      query: 'hello',
      limit: 5000,
      similarity: 0.7,
      isMultiSource: true
    });

    expect(recalled.lists).toHaveLength(2);
    expect(recalled.usingPluginScoreThreshold).toBe(false);
    expect(recalled.lists[0][0].id).not.toBe(recalled.lists[1][0].id);
    expect(recalled.lists[0][0].externalTargetFingerprint).toBe(prepared[0].targetFingerprint);
    expect(recalled.lists[1][0].externalTargetFingerprint).toBe(prepared[1].targetFingerprint);
    // 多源模式下不向外部插件透传裸 similarity 阈值，由统一 Rerank 排序
    for (const call of mocks.searchExternalDatasetPlugin.mock.calls) {
      expect(call[0].input.scoreThreshold).toBeUndefined();
    }
  });

  it('shares plugin details only within the same request and source, never credentials or targets', async () => {
    const datasets = ['system', 'system', 'other'].map((source, i) => ({
      ...baseDataset,
      _id: String(i),
      externalDatasetConfig: {
        ...baseDataset.externalDatasetConfig,
        source,
        remoteDatasetId: 'remote-' + i,
        secrets: { apiKey: { secret: 'enc:key-' + i } }
      }
    }));
    const prepare = () => prepareExternalDatasetSearchTargets({ datasets, textQueries: ['hello'] });
    const targets = await prepare();
    expect(mocks.getExternalDatasetPluginDetail).toHaveBeenCalledTimes(2);
    expect(targets.map((t) => [t.remoteDatasetId, t.decryptedSecrets?.apiKey])).toEqual([
      ['remote-0', 'key-0'],
      ['remote-1', 'key-1'],
      ['remote-2', 'key-2']
    ]);
    expect(targets[0].targetFingerprint).not.toBe(targets[1].targetFingerprint);
    await prepare();
    expect(mocks.getExternalDatasetPluginDetail).toHaveBeenCalledTimes(4);
  });

  it('normalizes chunks without fabricating scores, binds target fingerprint, and strips invalid URLs', () => {
    const fingerprint = buildExternalDatasetTargetFingerprint({
      config: baseDataset.externalDatasetConfig,
      secretSchema: basePluginDetail.secretSchema
    });
    const items = normalizeExternalDatasetChunks({
      datasetId: externalDatasetId,
      datasetName: 'Fallback KB',
      supportsGetDocument: true,
      externalTargetFingerprint: fingerprint,
      chunks: [
        {
          id: 'c-1',
          documentId: 'doc-1',
          content: 'Valid chunk with score',
          sourceName: 'Guide.md',
          sourceUrl: 'https://docs.example.com/guide',
          score: 0.87,
          metadata: { tag: 'v1' }
        },
        {
          content: 'Chunk with malformed hostless url',
          sourceUrl: 'https://'
        },
        {
          content: 'Chunk with javascript url',
          sourceUrl: 'javascript:alert(1)'
        },
        {
          content: '   '
        }
      ]
    });

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      id: expect.stringMatching(/^ext-[0-9a-f]{8}-[0-9a-f]{16}$/),
      externalTargetFingerprint: fingerprint,
      q: 'Valid chunk with score',
      a: '',
      sourceName: 'Guide.md',
      metadata: { tag: 'v1' },
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.87, index: 0 }],
      externalSource: {
        documentId: 'doc-1',
        sourceUrl: 'https://docs.example.com/guide',
        chunkId: 'c-1',
        capabilities: { getDocument: true }
      }
    });
    expect(items[1].externalSource?.sourceUrl).toBeUndefined();
    expect(items[2].externalSource?.sourceUrl).toBeUndefined();
    expect(items[2].score).toEqual([]);
  });

  it('produces dataset-scoped Markdown-safe citation IDs so multi-node concat preserves chunks with identical remote IDs', () => {
    const chunksA = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-a',
      datasetName: 'External A',
      chunks: [{ id: '1', content: 'Content from A', score: 0.9 }]
    });
    const chunksB = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-b',
      datasetName: 'External B',
      chunks: [{ id: '1', content: 'Content from B', score: 0.8 }]
    });
    const chunksADup = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-a',
      datasetName: 'External A',
      chunks: [{ id: '1', content: 'Content from A', score: 0.7 }]
    });

    expect(chunksA[0].id).toBe(chunksADup[0].id);
    expect(chunksA[0].id).not.toBe(chunksB[0].id);

    const merged = datasetSearchResultConcat([
      { weight: 1, list: chunksA },
      { weight: 1, list: chunksB }
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.map((item) => item.q)).toEqual(['Content from A', 'Content from B']);
  });

  it('enforces local token limit truncation and topk cap', async () => {
    const items = normalizeExternalDatasetChunks({
      datasetId: externalDatasetId,
      datasetName: 'KB',
      chunks: [
        { id: '1', content: '12345' },
        { id: '2', content: '12345' },
        { id: '3', content: '12345' }
      ]
    });

    const truncated = await truncateExternalChunksByTokenLimit({
      items,
      limit: 10
    });
    expect(truncated.map((item) => item.id)).toEqual([items[0].id, items[1].id]);

    const capped = await truncateExternalChunksByTokenLimit({
      items,
      limit: 100,
      topk: 1
    });
    expect(capped.map((item) => item.id)).toEqual([items[0].id]);

    const bigItems = normalizeExternalDatasetChunks({
      datasetId: externalDatasetId,
      datasetName: 'KB',
      chunks: [{ id: 'big', content: 'abcdefghij' }]
    });
    const firstOverBudget = await truncateExternalChunksByTokenLimit({
      items: bigItems,
      limit: 4
    });
    expect(firstOverBudget).toHaveLength(1);
    expect(firstOverBudget[0]).toMatchObject({ id: bigItems[0].id, q: 'abcd', a: '' });
  });

  it('enforces strict cross-source token budget for single-node native+external hybrid search when top external chunk exceeds maxTokens', async () => {
    const longExternalText = 'E'.repeat(50);
    const secondExternalText = 'S'.repeat(20);
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [
        { id: 'ext-huge', content: longExternalText, sourceName: 'Big.md', score: 0.99 },
        { id: 'ext-second', content: secondExternalText, sourceName: 'Next.md', score: 0.85 }
      ]
    });
    const res = await defaultSearchDatasetData({
      teamId,
      histories: [],
      datasetIds: [nativeDatasetId],
      model: embeddingModel,
      externalDatasets: [baseDataset],
      textQueries: ['budget test'],
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      rerankModel,
      limit: 12,
      metadataFilterEnabled: false
    });

    // 单节点原生+外部混选下，首条外部超长分块必须严格截断至 <= maxTokens，且超预算后续条目不再纳入。
    expect(res.searchRes).toHaveLength(1);
    expect(res.searchRes[0]?.q).toBe('E'.repeat(12));
    expect(res.searchRes[0]?.a).toBe('');
    expect(await mocks.countPromptTokens(res.searchRes[0]!.q)).toBeLessThanOrEqual(12);
  });

  it('ignores local collectionFilterMatch on external datasets while keeping explicit externalFilter gate for open APIs', async () => {
    const externalSearch = {
      teamId,
      histories: [],
      datasetIds: [],
      externalDatasets: [baseDataset],
      textQueries: ['hello'],
      limit: 1000,
      metadataFilterEnabled: true
    };
    const hybridSearch = {
      ...externalSearch,
      datasetIds: [nativeDatasetId],
      model: embeddingModel,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      rerankModel
    };
    // 1. 工作流/Agent/应用混选：带 tags 或 collectionIds 的本地 collectionFilterMatch 仅作用于本地原生库，外部插件未声明 filter 也不抛错
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [{ id: 'ext-ok', content: 'External hit without filter', score: 0.91 }]
    });
    const localTagFilter = JSON.stringify({
      collectionIds: ['68ad85a7463006c963799a06'],
      tags: { $and: [{ dept: { $eq: 'ops' } }] }
    });

    const hybridRes = await defaultSearchDatasetData({
      ...hybridSearch,
      collectionFilterMatch: localTagFilter
    });

    expect(hybridRes.searchRes).toHaveLength(1);
    expect(mocks.filterCollectionByMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [nativeDatasetId],
        collectionFilterMatch: localTagFilter
      })
    );
    expect(mocks.searchExternalDatasetPlugin).toHaveBeenCalledTimes(1);
    expect(mocks.searchExternalDatasetPlugin.mock.calls[0]?.[0]?.input).not.toHaveProperty(
      'filter'
    );

    // 2. 开放 API / Invoke 显式传入 externalFilter：不支持 filter 的插件、本地 collectionIds、$fromMigration 与未知字段均在计费前拒绝
    mocks.searchExternalDatasetPlugin.mockClear();
    mocks.getVectors.mockClear();
    await expect(
      defaultSearchDatasetData({
        ...hybridSearch,
        externalFilter: { tags: { and: [{ tag: 'dept', op: '$eq', value: 'ops' }] } }
      })
    ).rejects.toThrow(UserConfigError);

    mocks.getExternalDatasetPluginDetail.mockResolvedValue(filterPlugin);

    mocks.getExternalDatasetPluginDetail.mockClear();
    for (const externalFilter of [
      { collectionIds: ['68ad85a7463006c963799a06'] },
      { tags: { and: [{ tag: '$fromMigration', op: '$contains', value: 'finance' }] } },
      { tags: { or: [{ tag: ' $fromMigration ', op: '$eq', value: 'legacy' }] } },
      { localOnlyField: 'nope' },
      { tags: { $and: [{ dept: { $eq: 'ops' } }] } },
      { createTime: { $gte: '2026-01-01T00:00:00Z' } }
    ]) {
      await expect(
        defaultSearchDatasetData({
          ...externalSearch,
          datasetIds: [nativeDatasetId],
          model: embeddingModel,
          externalFilter
        })
      ).rejects.toThrow('Unsupported external dataset filter');
    }
    expect(mocks.getExternalDatasetPluginDetail).not.toHaveBeenCalled();

    await expect(
      defaultSearchDatasetData({ ...externalSearch, imageQueries: ['https://example.com/a.png'] })
    ).rejects.toThrow(UserConfigError);

    expect(mocks.getVectors).not.toHaveBeenCalled();
    expect(mocks.searchExternalDatasetPlugin).not.toHaveBeenCalled();

    // 3. 开放 API 显式传入合法规范 filter 且插件支持 filter 时正常转发
    const canonicalFilter = {
      tags: { and: [{ tag: 'dept', op: '$eq', value: 'ops' }] },
      createTime: { gte: '2026-01-01T00:00:00Z' }
    };
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [{ id: 'f1', content: 'Filtered hit', score: 0.9 }]
    });
    await defaultSearchDatasetData({ ...externalSearch, externalFilter: canonicalFilter });
    expect(mocks.searchExternalDatasetPlugin.mock.calls[0]?.[0]?.input?.filter).toEqual(
      canonicalFilter
    );
  });

  it('decrypts secrets, passes remoteDatasetId and supported params, and truncates locally via defaultSearchDatasetData', async () => {
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [
        { id: 'k1', content: 'First hit', sourceName: 'Doc A', score: 0.92 },
        { id: 'k2', content: 'Second hit that exceeds budget', sourceName: 'Doc B' }
      ]
    });

    const res = await defaultSearchDatasetData({
      teamId,
      tmbId: 'tmb-1',
      histories: [],
      datasetIds: [],
      externalDatasets: [baseDataset],
      textQueries: ['refund policy'],
      limit: 15,
      topk: 5,
      externalSimilarity: 0.6,
      metadataFilterEnabled: false
    });

    expect(mocks.searchExternalDatasetPlugin).toHaveBeenCalledTimes(1);
    const [params, options] = mocks.searchExternalDatasetPlugin.mock.calls[0];
    expect(params).toMatchObject({
      pluginId: 'dify',
      source: 'system',
      remoteDatasetId: 'remote-ds-1',
      secrets: {
        baseUrl: 'https://dify.example.com',
        apiKey: 'sk-live-key'
      },
      input: {
        query: 'refund policy',
        topK: 5,
        scoreThreshold: 0.6
      }
    });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(res.embeddingTokens).toBe(0);
    expect(res.reRankInputTokens).toBe(0);
    expect(res.searchRes.map((item) => item.externalSource?.chunkId)).toEqual(['k1']);
  });

  it('ignores unsupported imageQueries in multimodal chat when textQueries exist and strictExternalImageGate=false', async () => {
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [{ id: 'c-mm', content: 'Multimodal fallback hit' }]
    });

    const res = await defaultSearchDatasetData({
      teamId,
      histories: [],
      datasetIds: [],
      externalDatasets: [baseDataset],
      textQueries: ['explain this screenshot'],
      imageQueries: ['https://example.com/a.png'],
      strictExternalImageGate: false,
      limit: 1000,
      metadataFilterEnabled: false
    });
    expect(res.searchRes.map((item) => item.externalSource?.chunkId)).toEqual(['c-mm']);
    expect(mocks.searchExternalDatasetPlugin.mock.calls[0]?.[0]?.input).not.toHaveProperty(
      'imageUrls'
    );

    await expect(
      defaultSearchDatasetData({
        teamId,
        histories: [],
        datasetIds: [],
        externalDatasets: [baseDataset],
        textQueries: [],
        imageQueries: ['https://example.com/a.png'],
        strictExternalImageGate: false,
        limit: 1000,
        metadataFilterEnabled: false
      })
    ).rejects.toThrow(UserConfigError);
  });

  it.each([
    ['routeFail', 'Vector route failed', 0],
    ['cancelFailure', undefined, 0],
    ['pluginFail', 'Upstream timeout', 0],
    ['rerankFail', 'Rerank service failed', 0],
    ['laterBatchFail', 'Second batch failed', 17],
    ['emptyBatch', 'Invalid rerank result', 29],
    ['invalidUsage', undefined, 17 + 'Other policy'.length + 'refund\nrefund policy'.length],
    ['cancelAfterBatch', undefined, 17],
    ['success', undefined, 29]
  ] as const)('accounts for hybrid usage on %s', async (scenario, error, tokens) => {
    mocks.queryExtension.mockResolvedValueOnce({
      rawQuery: 'refund',
      extensionQueries: ['refund policy'],
      llmModel: extensionModel.model,
      embeddingModel: embeddingModel.model,
      requestId: 'req-ext-hybrid',
      seconds: 0.2,
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      usedUserOpenAIKey: false,
      embeddingTokens: 45
    });
    mocks.getImageCaptionQueries.mockResolvedValueOnce({
      model: extensionModel.model,
      queries: ['invoice photo'],
      inputTokens: 80,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      requestIds: ['cap-1'],
      seconds: 0.3,
      usedUserOpenAIKey: false
    });
    let resolveVectorsPaid: (() => void) | undefined;
    const vectorsPaid = new Promise<void>((resolve) => {
      resolveVectorsPaid = resolve;
    });
    mocks.getVectors.mockImplementationOnce(async () => {
      resolveVectorsPaid?.();
      return {
        tokens: 37,
        vectors: [
          [0.1, 0.2],
          [0.3, 0.4]
        ]
      };
    });

    const stopController = new AbortController();
    if (scenario === 'routeFail') {
      mocks.getDatasetVectorSearchData.mockRejectedValueOnce(new Error('Vector route failed'));
    }
    if (scenario === 'cancelFailure') {
      mocks.recallFromVectorStore.mockImplementationOnce(async () => {
        stopController.abort('user stop');
        throw new Error('Vector read failed after stop');
      });
    }
    mocks.searchExternalDatasetPlugin.mockImplementationOnce(async () => {
      await vectorsPaid;
      await new Promise((resolve) => setImmediate(resolve));
      if (scenario === 'pluginFail') {
        throw new Error('Upstream timeout');
      }
      return {
        chunks: [
          { id: 'ext-hit', content: 'External policy match', score: 0.9 },
          { id: 'ext-next', content: 'Other policy', score: 0.8 }
        ]
      };
    });
    if (scenario === 'rerankFail') {
      mocks.postRerank.mockRejectedValueOnce(new Error('Rerank service failed'));
    } else {
      mocks.postRerank.mockImplementationOnce(async () => {
        if (scenario === 'cancelAfterBatch') stopController.abort('stop');
        return {
          data: {
            results: [{ index: 0, relevance_score: 0.95 }],
            meta: { tokens: { input_tokens: 17 } }
          }
        };
      });
      if (scenario === 'laterBatchFail') {
        mocks.postRerank.mockRejectedValueOnce(new Error('Second batch failed'));
      } else if (scenario === 'invalidUsage' || scenario === 'emptyBatch') {
        mocks.postRerank.mockResolvedValueOnce({
          data: {
            results: scenario === 'emptyBatch' ? [] : [{ index: 0, relevance_score: 0.8 }],
            meta: { tokens: { input_tokens: scenario === 'invalidUsage' ? '12' : 12 } }
          }
        });
      }
    }

    const collector = createDatasetSearchUsageCollector({
      embeddingModel,
      rerankModel,
      extensionModel,
      vlmModel: extensionModel
    });

    const recordUsage = vi.fn(collector.recordStageUsage);
    const search = defaultSearchDatasetData({
      teamId,
      histories: [],
      datasetIds: [nativeDatasetId],
      model: embeddingModel,
      vlmModel: extensionModel,
      externalDatasets: [baseDataset],
      textQueries: ['refund'],
      imageQueries: ['https://example.com/invoice.png'],
      strictExternalImageGate: false,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: true,
      rerankModel: { ...rerankModel, config: { batchSize: 1 } },
      limit: 1000,
      metadataFilterEnabled: false,
      datasetSearchUsingExtensionQuery: true,
      datasetSearchExtensionModel: extensionModel,
      stopSignal: stopController.signal,
      onStageUsage: recordUsage
    });
    if (error) {
      await expect(search).rejects.toThrow(new Error(error));
    } else {
      await expect(search).resolves.toBeDefined();
    }
    const reports = recordUsage.mock.calls.filter(
      ([stage]) => stage.reRankInputTokens !== undefined
    );
    expect(reports).toEqual(tokens ? [[{ reRankInputTokens: tokens }]] : []);
    if (tokens) {
      expect(mocks.postRerank).toHaveBeenCalledTimes(scenario === 'cancelAfterBatch' ? 1 : 2);
      const charges = collector
        .toChatNodeUsages({ embeddingModuleName: 'embedding' })
        .filter((item) => item.modelId === rerankModel.modelId);
      expect(charges).toEqual([expect.objectContaining({ inputTokens: tokens })]);
    }
    expect(collector.toUsageItems().map((item) => `${item.phase}:${item.inputTokens}`)).toEqual([
      'embedding:37',
      ...(tokens ? [`rerank:${tokens}`] : []),
      'queryExtension:120',
      'queryExtensionEmbedding:45',
      'imageCaption:80'
    ]);
  });

  it('fails fast when plugin is unavailable', async () => {
    mocks.getExternalDatasetPluginDetail.mockRejectedValueOnce(new Error('Plugin disabled'));
    await expect(
      defaultSearchDatasetData({
        teamId,
        histories: [],
        datasetIds: [],
        externalDatasets: [baseDataset],
        textQueries: ['hello'],
        limit: 1000,
        metadataFilterEnabled: false
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('settles a failed vector route once and strips the target fingerprint on API success', async () => {
    mocks.getExternalDatasetPluginDetail.mockResolvedValue(filterPlugin);

    const onUsage = vi.fn(async () => {});
    const runSearch = (
      text: string,
      datasetIds: string[],
      models: { embeddings: EmbeddingModelDataType[]; rerank?: typeof rerankModel }
    ) =>
      searchDatasetsOrchestrator({
        params: DatasetSearchParamsSchema.parse({
          scope: {
            datasetIds,
            filter: { tags: { and: [{ tag: 'dept', op: '$eq', value: 'ops' }] } }
          },
          query: { text },
          retrieval: { mode: DatasetSearchModeEnum.embedding }
        }),
        context: {
          actor: { teamId, tmbId: '507f1f77bcf86cd799439002', isRoot: false },
          capabilities: { metadataFilter: true }
        },
        deps: {
          permissions: {
            loadReadableDataset: async ({ datasetId }) =>
              datasetId === externalDatasetId
                ? baseDataset
                : {
                    _id: nativeDatasetId,
                    teamId,
                    name: 'Native KB',
                    type: DatasetTypeEnum.dataset
                  },
            resolveReadableCollectionIds: async () => undefined
          },
          images: {
            isAuthorizedKey: () => true,
            createQueryUrl: async ({ key }) => key
          },
          resolveModels: async () => models,
          beforeSearch: async () => {},
          recall: defaultSearchDatasetData,
          onUsage
        }
      });
    mocks.getDatasetVectorSearchData.mockRejectedValueOnce(new Error('Vector route down'));
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({ chunks: [] });

    await expect(
      runSearch('route fail test', [nativeDatasetId, externalDatasetId], {
        embeddings: [embeddingModel],
        rerank: rerankModel
      })
    ).rejects.toThrow('Vector route down');

    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({
      items: [expect.objectContaining({ phase: 'embedding', inputTokens: 37 })]
    });

    // 成功出口：验证 API filter 与工作流/Agent Mongo AST 归一化一致，且响应 list 剥离 externalTargetFingerprint
    onUsage.mockClear();
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [{ id: 'c-out', documentId: 'doc-out', content: 'External answer', score: 0.9 }]
    });
    const apiRes = await runSearch('strip fp', [externalDatasetId], { embeddings: [] });
    expect(apiRes.list).toHaveLength(1);
    expect(apiRes.list[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(mocks.searchExternalDatasetPlugin.mock.calls.at(-1)?.[0]?.input?.filter).toEqual({
      tags: { and: [{ tag: 'dept', op: '$eq', value: 'ops' }] }
    });
  });

  it('limits each hit to advertised events and available locators, even if a chunk opts in', () => {
    const params = {
      datasetId: externalDatasetId,
      datasetName: 'External',
      chunks: [
        {
          id: 'seg-1',
          documentId: 'doc-1',
          content: 'Both',
          capabilities: { getDocument: true, getChunks: true }
        },
        {
          id: 'seg-1',
          documentId: 'doc-2',
          content: 'Preview only',
          capabilities: { getChunks: false }
        },
        { id: 'seg-only', content: 'Chunk only' },
        { documentId: 'doc-4', content: 'No chunk ID', capabilities: { getDocument: false } }
      ]
    };
    const hits = normalizeExternalDatasetChunks({
      ...params,
      supportsGetDocument: true,
      supportsGetChunks: true
    });
    expect(hits[0].id).not.toBe(hits[1].id);
    expect(hits.map((hit) => hit.externalSource?.capabilities)).toEqual([
      { getDocument: true, getChunks: true },
      { getDocument: true, getChunks: false },
      { getDocument: false, getChunks: true },
      { getDocument: false, getChunks: false }
    ]);
    expect(normalizeExternalDatasetChunks(params)[0].externalSource?.capabilities).toEqual({
      getDocument: false,
      getChunks: false
    });
  });
});
