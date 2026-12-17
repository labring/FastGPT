import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetTypeEnum, SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { datasetSearchResultConcat } from '@fastgpt/global/core/dataset/search/utils';

const mocks = vi.hoisted(() => ({
  getExternalDatasetPluginDetail: vi.fn(),
  searchExternalDatasetPlugin: vi.fn(),
  decryptSecret: vi.fn((cipher: string) => cipher.replace(/^enc:/, '')),
  countPromptTokens: vi.fn(async (text: string) => text.trim().length),
  queryExtension: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail,
  searchExternalDatasetPlugin: mocks.searchExternalDatasetPlugin
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  decryptSecret: mocks.decryptSecret
}));

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: mocks.countPromptTokens
}));

vi.mock('@fastgpt/service/core/ai/functions/queryExtension', () => ({
  queryExtension: mocks.queryExtension
}));

import {
  buildExternalDatasetChunkId,
  normalizeExternalDatasetChunks,
  resolveSingleExternalDatasetTarget,
  searchExternalDatasetCore,
  truncateExternalChunksByTokenLimit
} from '@fastgpt/service/core/dataset/search/externalDataset';

const baseDataset = {
  _id: 'ds-ext-1',
  teamId: 'team-1',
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
  supportedEvents: ['search', 'validate', 'listDatasets'],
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

describe('externalDataset search core', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getExternalDatasetPluginDetail.mockResolvedValue(basePluginDetail);
    mocks.countPromptTokens.mockImplementation(async (text: string) => text.trim().length);
  });

  it('enforces OD-1 no-mix rule across native and external datasets', () => {
    expect(
      resolveSingleExternalDatasetTarget([
        { _id: 'native-1', type: DatasetTypeEnum.dataset },
        { _id: 'native-2', type: DatasetTypeEnum.websiteDataset }
      ])
    ).toBeUndefined();

    expect(resolveSingleExternalDatasetTarget([baseDataset])).toEqual(baseDataset);

    expect(() =>
      resolveSingleExternalDatasetTarget([
        baseDataset,
        { _id: 'native-1', type: DatasetTypeEnum.dataset }
      ])
    ).toThrow(UserConfigError);

    expect(() =>
      resolveSingleExternalDatasetTarget([
        baseDataset,
        { _id: 'ds-ext-2', type: DatasetTypeEnum.externalDataset }
      ])
    ).toThrow(UserConfigError);
  });

  it('normalizes chunks without fabricating scores and strips unsafe sourceUrl schemes', () => {
    const items = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-1',
      datasetName: 'Fallback KB',
      chunks: [
        {
          id: 'c-1',
          content: 'Valid chunk with score',
          sourceName: 'Guide.md',
          sourceUrl: 'https://docs.example.com/guide',
          score: 0.87,
          metadata: { tag: 'v1' }
        },
        {
          content: 'Chunk without score and unsafe url',
          sourceUrl: 'javascript:alert(1)'
        },
        {
          content: '   '
        }
      ]
    });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: buildExternalDatasetChunkId({ datasetId: 'ds-ext-1', rawChunkId: 'c-1' }),
      q: 'Valid chunk with score',
      a: '',
      sourceName: 'Guide.md',
      sourceUrl: 'https://docs.example.com/guide',
      isExternalDataset: true,
      metadata: { tag: 'v1', remoteChunkId: 'c-1' },
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.87, index: 0 }]
    });
    expect(items[0].id).toMatch(/^ext-[a-f0-9]{8}-[a-f0-9]{16}$/);
    expect(items[1]).toMatchObject({
      q: 'Chunk without score and unsafe url',
      sourceName: 'Fallback KB',
      isExternalDataset: true,
      score: []
    });
    expect(items[1].id).toMatch(/^ext-[a-f0-9]{8}-[a-f0-9]{16}$/);
    expect(items[1].sourceUrl).toBeUndefined();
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

    // 同库同远端 ID 保持稳定可去重，跨库同远端 ID 互不冲突
    expect(chunksA[0].id).toBe(chunksADup[0].id);
    expect(chunksA[0].id).not.toBe(chunksB[0].id);
    expect(chunksA[0].metadata).toEqual({ remoteChunkId: '1' });
    expect(chunksB[0].metadata).toEqual({ remoteChunkId: '1' });

    const merged = datasetSearchResultConcat([
      { weight: 1, list: chunksA },
      { weight: 1, list: chunksB }
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.map((item) => item.q)).toEqual(['Content from A', 'Content from B']);
  });

  it('enforces local token limit truncation and topk cap', async () => {
    const items = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-1',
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

    // 首条即超预算时截断首条文本至预算内，不返回空数组
    const bigItems = normalizeExternalDatasetChunks({
      datasetId: 'ds-ext-1',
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

  it('rejects unsupported filter or imageQueries with UserConfigError instead of silently dropping', async () => {
    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: ['hello'],
        limit: 1000,
        filter: { department: 'eng' }
      })
    ).rejects.toThrow(UserConfigError);

    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: ['hello'],
        imageQueries: ['https://example.com/a.png'],
        limit: 1000
      })
    ).rejects.toThrow(UserConfigError);

    expect(mocks.searchExternalDatasetPlugin).not.toHaveBeenCalled();
  });

  it('decrypts secrets, passes remoteDatasetId and supported params, and truncates locally', async () => {
    mocks.searchExternalDatasetPlugin.mockResolvedValue({
      chunks: [
        { id: 'k1', content: 'First hit', sourceName: 'Doc A', score: 0.92 },
        { id: 'k2', content: 'Second hit that exceeds budget', sourceName: 'Doc B' }
      ]
    });

    const res = await searchExternalDatasetCore({
      dataset: baseDataset,
      teamId: 'team-1',
      tmbId: 'tmb-1',
      textQueries: ['refund policy'],
      limit: 15,
      topk: 5,
      similarity: 0.6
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
      },
      systemVar: {
        app: {
          id: 'team-1',
          name: 'Dify KB'
        },
        chat: {
          uid: 'tmb-1',
          chatId: 'tmb-1'
        }
      }
    });
    expect(options?.signal).toBeInstanceOf(AbortSignal);

    expect(res.embeddingTokens).toBe(0);
    expect(res.reRankInputTokens).toBe(0);
    expect(res.searchRes.map((item) => item.id)).toEqual([
      buildExternalDatasetChunkId({ datasetId: 'ds-ext-1', rawChunkId: 'k1' })
    ]);
  });

  it('ignores unsupported imageQueries in multimodal chat when textQueries exist and strictImageGate=false', async () => {
    mocks.searchExternalDatasetPlugin.mockResolvedValue({
      chunks: [{ id: 'c-mm', content: 'Multimodal fallback hit' }]
    });

    const res = await searchExternalDatasetCore({
      dataset: baseDataset,
      teamId: 'team-1',
      textQueries: ['explain this screenshot'],
      imageQueries: ['https://example.com/a.png'],
      strictImageGate: false,
      limit: 1000
    });
    expect(res.searchRes.map((item) => item.id)).toEqual([
      buildExternalDatasetChunkId({ datasetId: 'ds-ext-1', rawChunkId: 'c-mm' })
    ]);
    expect(mocks.searchExternalDatasetPlugin.mock.calls[0]?.[0]?.input).not.toHaveProperty(
      'imageUrls'
    );

    // 纯图无文本时即便 strictImageGate=false 仍应明确拒绝
    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: [],
        imageQueries: ['https://example.com/a.png'],
        strictImageGate: false,
        limit: 1000
      })
    ).rejects.toThrow(UserConfigError);
  });

  it('rejects image-only requests with UserConfigError even when plugin declares imageUrls support', async () => {
    mocks.getExternalDatasetPluginDetail.mockResolvedValueOnce({
      ...basePluginDetail,
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          imageUrls: { type: 'array' }
        }
      }
    });

    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: [],
        imageQueries: ['https://example.com/a.png'],
        limit: 1000
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.searchExternalDatasetPlugin).not.toHaveBeenCalled();
  });

  it('propagates queryExtension llmModel and usedUserOpenAIKey accurately for billing', async () => {
    mocks.queryExtension.mockResolvedValueOnce({
      rawQuery: 'how to pay',
      extensionQueries: ['billing methods'],
      llmModel: 'gpt-4o-mini',
      embeddingModel: '',
      requestId: 'req-ext-1',
      seconds: 0.4,
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      usedUserOpenAIKey: false,
      embeddingTokens: 0
    });
    mocks.searchExternalDatasetPlugin.mockResolvedValueOnce({
      chunks: [{ id: 'b1', content: 'Billing guide' }]
    });

    const extensionModel: LLMModelDataType = {
      modelId: 'internal-id-123',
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

    const res = await searchExternalDatasetCore({
      dataset: baseDataset,
      teamId: 'team-1',
      textQueries: ['how to pay'],
      limit: 1000,
      userKey: { key: '', baseUrl: '' },
      datasetSearchUsingExtensionQuery: true,
      datasetSearchExtensionModel: extensionModel
    });

    expect(res.queryExtensionResult).toMatchObject({
      llmModel: 'gpt-4o-mini',
      usedUserOpenAIKey: false,
      inputTokens: 120,
      outputTokens: 30,
      query: 'billing methods'
    });
  });

  it('invokes onQueryExtensionComplete before plugin recall so callers can bill usage even if plugin fails', async () => {
    mocks.queryExtension.mockResolvedValueOnce({
      rawQuery: 'refund',
      extensionQueries: ['refund policy'],
      llmModel: 'gpt-4o-mini',
      embeddingModel: '',
      requestId: 'req-ext-fail',
      seconds: 0.2,
      inputTokens: 123,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      usedUserOpenAIKey: false,
      embeddingTokens: 0
    });
    mocks.searchExternalDatasetPlugin.mockRejectedValueOnce(new Error('Upstream timeout'));

    const onQueryExtensionComplete = vi.fn();
    const extensionModel: LLMModelDataType = {
      modelId: 'ext-model-id',
      provider: 'openai',
      model: 'gpt-4o-mini',
      name: 'gpt-4o-mini',
      type: ModelTypeEnum.llm,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { maxContext: 8192, maxResponse: 4096, quoteMaxToken: 4096 }
    };

    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: ['refund'],
        limit: 1000,
        datasetSearchUsingExtensionQuery: true,
        datasetSearchExtensionModel: extensionModel,
        onQueryExtensionComplete
      })
    ).rejects.toThrow('Upstream timeout');

    expect(onQueryExtensionComplete).toHaveBeenCalledTimes(1);
    expect(onQueryExtensionComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 123,
        outputTokens: 10,
        usedUserOpenAIKey: false
      })
    );
  });

  it('fails fast when plugin is unavailable or upstream search fails', async () => {
    mocks.getExternalDatasetPluginDetail.mockRejectedValueOnce(new Error('Plugin disabled'));
    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: ['hello'],
        limit: 1000
      })
    ).rejects.toThrow(UserConfigError);

    mocks.searchExternalDatasetPlugin.mockRejectedValueOnce(new Error('Upstream 502'));
    await expect(
      searchExternalDatasetCore({
        dataset: baseDataset,
        teamId: 'team-1',
        textQueries: ['hello'],
        limit: 1000
      })
    ).rejects.toThrow('Upstream 502');
  });
});
