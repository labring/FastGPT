import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { DatasetSearchModeEnum, SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  countPromptTokensMock,
  createLLMResponseMock,
  defaultSearchDatasetDataMock,
  filterDatasetsByTmbIdMock,
  loadWorkflowDatasetResourceMock,
  getDatasetSearchVlmModelMock,
  formatModelChars2PointsMock,
  resolveReadableCollectionIdsMock
} = vi.hoisted(() => ({
  countPromptTokensMock: vi.fn(),
  createLLMResponseMock: vi.fn(),
  defaultSearchDatasetDataMock: vi.fn(),
  filterDatasetsByTmbIdMock: vi.fn(),
  loadWorkflowDatasetResourceMock: vi.fn(),
  getDatasetSearchVlmModelMock: vi.fn(),
  formatModelChars2PointsMock: vi.fn(),
  resolveReadableCollectionIdsMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/dataset/search', () => ({
  defaultSearchDatasetData: defaultSearchDatasetDataMock
}));

vi.mock('@fastgpt/service/core/dataset/search/vlm', () => ({
  getDatasetSearchVlmModel: getDatasetSearchVlmModelMock
}));

vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadWorkflowDatasetResource: loadWorkflowDatasetResourceMock
}));

vi.mock('@fastgpt/service/core/dataset/utils', () => ({
  filterDatasetsByTmbId: filterDatasetsByTmbIdMock
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => {
  const createHandle = () => ({
    getDefaultModelData: vi.fn(),
    getModelData: vi.fn(
      (
        { modelId, model }: { modelId?: string; model?: string },
        { type, vision }: { type?: string; vision?: boolean } = {}
      ) => {
        if (type === 'rerank')
          return {
            modelId: 'rerank-model',
            name: 'Rerank Model',
            config: {}
          };
        if (type === 'embedding') {
          return {
            model: 'embedding-model',
            name: 'Embedding Model',
            config: {}
          };
        }
        if (vision) {
          return modelId || model
            ? {
                modelId,
                model,
                name: `${model ?? modelId} name`,
                config: { vision: true }
              }
            : undefined;
        }
        return {
          modelId: '68ad85a7463006c963799a43',
          model,
          name: `${model} name`,
          config: { maxContext: 1000 }
        };
      }
    ),
    getOptionalVlmModelData: vi.fn(({ modelId, model }: { modelId?: string; model?: string }) =>
      modelId || model
        ? {
            modelId,
            model,
            name: `${model ?? modelId} name`,
            config: { vision: true }
          }
        : undefined
    )
  });
  return {
    getSystemModelHandle: async () => createHandle(),
    getTeamModelHandle: async () => createHandle()
  };
});

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: countPromptTokensMock
}));

vi.mock('@fastgpt/service/core/ai/llm/compress/constants', () => ({
  calculateCompressionThresholds: vi.fn(() => ({
    datasetSearchSelection: 1
  }))
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: formatModelChars2PointsMock
}));

// Collection 级权限解析依赖真实 DB 查询，单测只关心「是否按鉴权结果透传可读集合」。
vi.mock('@fastgpt/service/support/permission/collection/auth', () => ({
  resolveReadableCollectionIds: resolveReadableCollectionIdsMock
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
}));

import { dispatchAgentDatasetSearch as dispatchAgentDatasetSearchWithoutContext } from '../../../../../../../core/workflow/dispatch/ai/agent/sub/dataset';
import { createTestWorkflowDispatch } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const dispatchAgentDatasetSearch = createTestWorkflowDispatch(
  dispatchAgentDatasetSearchWithoutContext
);

const llmModelData = (model: string) =>
  ({
    modelId: '68ad85a7463006c963799a43',
    model,
    name: `${model} name`,
    config: { maxContext: 1000 }
  }) as any;

describe('dispatchAgentDatasetSearch', () => {
  it.each([true, false])(
    'gates mapping fields and instructions with the deployment feature (%s)',
    async (enabled) => {
      const previous = serviceEnv.DATASET_SYNONYM_ENABLED;
      serviceEnv.DATASET_SYNONYM_ENABLED = enabled;
      countPromptTokensMock.mockResolvedValue(0);
      const quote = {
        id: 'chunk',
        q: 'alias',
        a: 'answer',
        sourceName: 'doc.md',
        synonymMappings: { alias: 'standard' },
        score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
      };
      defaultSearchDatasetDataMock.mockResolvedValue({
        searchRes: [quote],
        embeddingTokens: 0,
        reRankInputTokens: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      });
      try {
        const result = await dispatchAgentDatasetSearch({
          args: JSON.stringify({ query: ['alias'] }),
          teamId: 'team_1',
          tmbId: 'tmb_1',
          llmModel: llmModelData('gpt-main'),
          datasetParams: {
            datasets: [{ datasetId: 'dataset_1' }],
            similarity: 0.4,
            limit: 5000,
            searchMode: DatasetSearchModeEnum.embedding,
            usingReRank: false
          }
        });
        expect(pushTrack.datasetSearch).toHaveBeenCalledExactlyOnceWith({
          teamId: 'team_1',
          datasetIds: ['dataset_1']
        });
        expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
          expect.objectContaining({ metadataFilterEnabled: false })
        );
        const response = JSON.parse(result.response);
        expect(response.cites[0].content).toBe('alias\nanswer');
        if (enabled) {
          expect(response.prompt).toContain('synonymMappings');
          expect(response.cites[0]).toMatchObject({
            synonymMappings: { alias: 'standard' }
          });
        } else {
          expect(response.prompt).toBe(getDatasetSearchToolResponsePrompt());
          expect(response.cites[0]).not.toHaveProperty('synonymMappings');
        }
      } finally {
        serviceEnv.DATASET_SYNONYM_ENABLED = previous;
      }
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    getDatasetSearchVlmModelMock.mockResolvedValue({
      model: 'vlm-model',
      name: 'vlm-model name',
      config: { vision: true }
    });
    loadWorkflowDatasetResourceMock.mockResolvedValue({
      vectorModel: 'embedding-model',
      vlmModel: 'vlm-model'
    });
    filterDatasetsByTmbIdMock.mockImplementation(async ({ datasetIds }) => datasetIds);
    resolveReadableCollectionIdsMock.mockResolvedValue(undefined);
    countPromptTokensMock.mockResolvedValue(100);
    createLLMResponseMock.mockResolvedValue({
      answerText: '[chunk_2]',
      requestId: 'req_chunk_selection',
      usage: {
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 5,
        cacheCreationTokens: 1,
        usedUserOpenAIKey: false
      }
    });
    formatModelChars2PointsMock.mockImplementation(
      ({
        model,
        inputTokens = 0,
        outputTokens = 0
      }: {
        model?: string;
        inputTokens?: number;
        outputTokens?: number;
      }) => ({
        modelName: `${model || 'unknown'} name`,
        totalPoints: (inputTokens + outputTokens) / 100
      })
    );
  });

  it('adds query extension and chunk selection as dataset search child node responses', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [
        {
          id: 'chunk_1',
          q: 'question 1',
          a: 'answer 1',
          sourceName: 'doc.md',
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
        },
        {
          id: 'chunk_2',
          q: 'question 2',
          a: 'answer 2',
          sourceName: 'doc.md',
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }]
        }
      ],
      embeddingTokens: 20,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      queryExtensionResult: {
        llmModel: llmModelData('gpt-query'),
        requestId: 'req_query_extension',
        seconds: 1.2,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
        usedUserOpenAIKey: false,
        embeddingModel: 'embedding-query',
        embeddingTokens: 6,
        query: 'origin\nexpanded'
      }
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        rerankCandidateNum: 30,
        datasetSearchUsingExtensionQuery: true,
        collectionFilterMatch: {
          logic: 'AND',
          conditions: [{ tag: 'price', tagType: 'number', op: '$gte', value: 10 }]
        }
      } as any
    });

    expect(result.nodeSummary).toEqual({});
    expect(result.nodeResponse).not.toHaveProperty('llmRequestIds');
    expect(result.nodeResponse).not.toHaveProperty('queryExtensionResult');
    expect(result.nodeResponse).not.toHaveProperty('query');
    expect(result.nodeResponse?.datasetQueries).toEqual(['origin']);
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        textQueries: ['origin'],
        rerankCandidateNum: 30,
        collectionFilterMatch: JSON.stringify({
          tags: { $and: [{ price: { $gte: 10 } }] }
        })
      })
    );
    expect(result.nodeResponse?.childrenResponses).toEqual([
      expect.objectContaining({
        id: 'req_query_extension',
        nodeId: 'req_query_extension',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        moduleName: 'common:core.module.template.Query extension',
        moduleLogo: 'core/workflow/template/datasetSearch',
        runningTime: 1.2,
        modelId: '68ad85a7463006c963799a43',
        llmRequestIds: ['req_query_extension'],
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
        totalPoints: 0.15,
        textOutput: 'origin\nexpanded'
      }),
      expect.objectContaining({
        id: 'req_chunk_selection',
        nodeId: 'req_chunk_selection',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        moduleName: 'account_usage:dataset_chunk_selection',
        moduleLogo: 'core/workflow/template/datasetSearch',
        modelId: '68ad85a7463006c963799a43',
        llmRequestIds: ['req_chunk_selection'],
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 5,
        cacheCreationTokens: 1,
        totalPoints: 0.09,
        textOutput: 'chunk_2'
      })
    ]);
    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          totalPoints: 0.15
        }),
        expect.objectContaining({
          moduleName: 'account_usage:dataset_chunk_selection',
          totalPoints: 0.09
        })
      ])
    );
    expect(JSON.parse(result.response)).toEqual({
      prompt: expect.stringContaining('[id](CITE)'),
      cites: [
        {
          id: 'chunk_2',
          sourceName: 'doc.md',
          content: 'question 2\nanswer 2'
        }
      ]
    });
    expect(result.nodeResponse?.quoteList?.map((item: { id: string }) => item.id)).toEqual([
      'chunk_2'
    ]);
    expect(result.nodeResponse?.totalPoints).toBeCloseTo(0.26);
  });

  it('passes the pre-rerank retrievalResults snapshot through to nodeResponse', async () => {
    const quote = {
      id: 'chunk_1',
      q: 'question 1',
      a: 'answer 1',
      sourceName: 'doc.md',
      score: [{ type: SearchScoreTypeEnum.reRank, value: 0.7, index: 0 }]
    };
    const recalled = {
      id: 'chunk_recalled',
      q: 'recalled',
      a: 'recalled answer',
      sourceName: 'doc.md',
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.5, index: 1 }]
    };

    // 检索层开启重排且 RETRIEVAL_RESULTS_LIMIT > 0 时才会产出该快照
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [quote],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: true,
      retrievalResults: [quote, recalled]
    });
    const withSnapshot = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankWeight: 0.5
      } as any
    });

    expect(withSnapshot.nodeResponse?.searchUsingReRank).toBe(true);
    expect(withSnapshot.nodeResponse?.quoteList?.map((item: { id: string }) => item.id)).toEqual([
      'chunk_1'
    ]);
    expect(
      withSnapshot.nodeResponse?.retrievalResults?.map((item: { id: string }) => item.id)
    ).toEqual(['chunk_1', 'chunk_recalled']);

    // 未重排时检索层不产出快照，nodeResponse 不应出现该键
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [quote],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    const withoutSnapshot = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        rerankWeight: 0.5
      } as any
    });

    expect(withoutSnapshot.nodeResponse).not.toHaveProperty('retrievalResults');
  });

  it('sets query extension and chunk selection LLM points to zero when user OpenAI key is valid', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [
        {
          id: 'chunk_1',
          q: 'question 1',
          a: 'answer 1',
          sourceName: 'doc.md',
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
        },
        {
          id: 'chunk_2',
          q: 'question 2',
          a: 'answer 2',
          sourceName: 'doc.md',
          score: [{ type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }]
        }
      ],
      embeddingTokens: 20,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      queryExtensionResult: {
        llmModel: llmModelData('gpt-query'),
        requestId: 'req_query_extension',
        seconds: 1.2,
        inputTokens: 10,
        outputTokens: 5,
        usedUserOpenAIKey: true,
        embeddingModel: 'embedding-query',
        embeddingTokens: 6,
        query: 'origin\nexpanded'
      }
    });

    const userKey = {
      key: 'user-key'
    } as any;
    createLLMResponseMock.mockResolvedValueOnce({
      answerText: '[chunk_2]',
      requestId: 'req_chunk_selection',
      usage: {
        inputTokens: 7,
        outputTokens: 2,
        usedUserOpenAIKey: true
      }
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      userKey,
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        datasetSearchUsingExtensionQuery: true
      } as any
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userKey
      })
    );
    expect(createLLMResponseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userKey
      })
    );
    expect(result.nodeResponse?.childrenResponses).toEqual([
      expect.objectContaining({
        moduleName: 'common:core.module.template.Query extension',
        totalPoints: 0
      }),
      expect.objectContaining({
        moduleName: 'account_usage:dataset_chunk_selection',
        totalPoints: 0
      })
    ]);
    expect(result.nodeSummary).toEqual({});
    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          totalPoints: 0
        }),
        expect.objectContaining({
          moduleName: 'account_usage:dataset_chunk_selection',
          totalPoints: 0
        }),
        expect.objectContaining({
          moduleName: 'account_usage:ai.query_extension_embedding',
          totalPoints: 0.06
        })
      ])
    );
  });

  it('keeps compatibility with legacy string query params', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: 'legacy query' }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        searchMode: DatasetSearchModeEnum.embedding
      } as any
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        textQueries: ['legacy query']
      })
    );
    expect(result.nodeResponse?.datasetQueries).toEqual(['legacy query']);
  });

  it('filters dataset ids by tmbId when dataset auth is enabled', async () => {
    filterDatasetsByTmbIdMock.mockResolvedValueOnce(['dataset_2']);
    resolveReadableCollectionIdsMock.mockResolvedValueOnce(['collection_2']);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false
    });

    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
        searchMode: DatasetSearchModeEnum.embedding,
        authTmbId: true
      } as any
    });

    expect(filterDatasetsByTmbIdMock).toHaveBeenCalledWith({
      datasetIds: ['dataset_1', 'dataset_2'],
      tmbId: 'tmb_1'
    });
    // 鉴权后的 dataset 列表继续下钻到 collection 级权限，可读集合必须透传给召回层。
    expect(resolveReadableCollectionIdsMock).toHaveBeenCalledWith({
      teamId: 'team_1',
      datasetIds: ['dataset_2'],
      tmbId: 'tmb_1'
    });
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: ['dataset_2'],
        readableCollectionIdList: ['collection_2']
      })
    );
  });

  it('stops dataset search when auth filtering removes all datasets', async () => {
    filterDatasetsByTmbIdMock.mockResolvedValueOnce([]);

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['origin'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        searchMode: DatasetSearchModeEnum.embedding,
        authTmbId: true
      } as any
    });

    expect(result).toEqual({
      response: 'No authorized dataset selected'
    });
    expect(loadWorkflowDatasetResourceMock).not.toHaveBeenCalled();
    expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
  });

  it('splits image urls from dataset search input and records image caption child response', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 3,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      imageCaptionResult: {
        model: 'vlm-model',
        inputTokens: 8,
        outputTokens: 4,
        requestIds: ['req_image_caption'],
        seconds: 0.7,
        usedUserOpenAIKey: false,
        queries: ['image caption']
      }
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({
        query: ['red shoes', 'https://files.example.com/product.png']
      }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [{ datasetId: 'dataset_1' }],
        searchMode: DatasetSearchModeEnum.embedding
      } as any
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        textQueries: ['red shoes'],
        imageQueries: ['https://files.example.com/product.png'],
        vlmModel: expect.objectContaining({ model: 'vlm-model' })
      })
    );
    expect(result.nodeResponse?.datasetQueries).toEqual([
      'red shoes',
      'https://files.example.com/product.png'
    ]);
    expect(result.nodeResponse?.childrenResponses).toEqual([
      expect.objectContaining({
        id: 'req_image_caption',
        moduleName: 'chat:image_parse',
        llmRequestIds: ['req_image_caption'],
        totalPoints: 0.12,
        textOutput: 'image caption'
      }),
      expect.objectContaining({
        id: 'req_chunk_selection',
        moduleName: 'account_usage:dataset_chunk_selection',
        llmRequestIds: ['req_chunk_selection'],
        totalPoints: 0.09
      })
    ]);
    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'account_usage:image_parse',
          totalPoints: 0.12
        })
      ])
    );
  });

  it('normalizes and deduplicates uppercase 24-hex datasetIds in agent dataset search', async () => {
    const datasetId = '6b23a389681a1ecb8ac18a73';
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 2,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: 'hello' }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [datasetId.toUpperCase(), datasetId].map((id) => ({
          datasetId: id,
          name: 'dataset',
          vectorModel: { model: 'text-embedding-3-small' }
        })),
        searchMode: DatasetSearchModeEnum.embedding,
        authTmbId: true
      }
    });

    expect(filterDatasetsByTmbIdMock).toHaveBeenCalledWith({
      datasetIds: [datasetId],
      tmbId: 'tmb_1'
    });
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [datasetId]
      })
    );
  });
});

import { serviceEnv } from '../../../../../../../env';
import { getDatasetSearchToolResponsePrompt } from '@fastgpt/global/core/ai/prompt/dataset.const';
