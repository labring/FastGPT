import type { DefaultSearchDatasetDataProps } from '@fastgpt/service/core/dataset/search/type';
import { reportSearchUsage } from '../../../dataset/search.fixture';
import { createTestLLMModelData } from '../../../dataset/searchDispatch.fixture';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import {
  DatasetSearchModeEnum,
  DatasetTypeEnum,
  SearchScoreTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  countPromptTokensMock,
  createLLMResponseMock,
  defaultSearchDatasetDataMock,
  filterDatasetsByTmbIdMock,
  loadWorkflowDatasetResourcesMock,
  loadWorkflowAutoRerankModelResourceMock,
  findFirstDatasetSearchVlmModelMock,
  formatModelChars2PointsMock,
  getTeamModelHandleOverrideMock,
  resolveReadableCollectionIdsMock,
  isProVersionMock,
  extractMetadataFilterMock
} = vi.hoisted(() => ({
  countPromptTokensMock: vi.fn(),
  createLLMResponseMock: vi.fn(),
  defaultSearchDatasetDataMock: vi.fn(),
  filterDatasetsByTmbIdMock: vi.fn(),
  loadWorkflowDatasetResourcesMock: vi.fn(),
  loadWorkflowAutoRerankModelResourceMock: vi.fn(),
  findFirstDatasetSearchVlmModelMock: vi.fn(),
  formatModelChars2PointsMock: vi.fn(),
  getTeamModelHandleOverrideMock: vi.fn(),
  resolveReadableCollectionIdsMock: vi.fn(),
  isProVersionMock: vi.fn(() => false),
  extractMetadataFilterMock: vi.fn()
}));

vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  isProVersion: isProVersionMock
}));

vi.mock('@fastgpt/service/core/ai/functions/metadataFilter', () => ({
  extractMetadataFilter: extractMetadataFilterMock
}));

vi.mock('@fastgpt/service/core/dataset/search', () => ({
  defaultSearchDatasetData: async (props: DefaultSearchDatasetDataProps) => {
    const result = await defaultSearchDatasetDataMock(props);
    reportSearchUsage(props, result);
    return result;
  }
}));

vi.mock('@fastgpt/service/core/dataset/search/vlm', () => ({
  findFirstDatasetSearchVlmModel: findFirstDatasetSearchVlmModelMock
}));

vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadWorkflowDatasetResources: loadWorkflowDatasetResourcesMock,
  loadWorkflowAutoRerankModelResource: loadWorkflowAutoRerankModelResourceMock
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
            modelId: modelId ?? 'embedding-model-id',
            model: model ?? modelId ?? 'embedding-model',
            name: model === 'text-embedding-3' ? 'Text Embedding 3' : 'Embedding Model',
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
    getTeamModelHandle: async (params?: { teamId?: string }) =>
      (await getTeamModelHandleOverrideMock(params)) ?? createHandle()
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

// 模型数据取自共享夹具：字段与 LLMModelDataType 一致，不再用 as any 强转残缺对象。
const llmModelData = (model: string) =>
  createTestLLMModelData({
    model,
    name: `${model} name`
  });

describe('dispatchAgentDatasetSearch', () => {
  beforeEach(() => {
    isProVersionMock.mockReset().mockReturnValue(false);
    extractMetadataFilterMock.mockReset();
  });

  it('extracts automatic tag filter from the original user question rather than rewritten tool keywords', async () => {
    isProVersionMock.mockReturnValue(true);
    countPromptTokensMock.mockResolvedValue(0);
    const autoFilterJson = '{"tags":{"$and":[{"文档类型":{"$eq":"同义词"}}]}}';
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
      },
      filter: autoFilterJson,
      requestId: 'req-auto-1',
      seconds: 0.25,
      usage: {
        inputTokens: 10,
        outputTokens: 8,
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      // Agent rewrites search keywords and drops the tag constraint.
      args: JSON.stringify({ query: ['洋柿子 评价 口感'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      userQuery: '请只查找“文档类型”标签为“同义词”的文档，洋柿子相关评价是什么？',
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(extractMetadataFilterMock).toHaveBeenCalledTimes(1);
    expect(extractMetadataFilterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '请只查找“文档类型”标签为“同义词”的文档，洋柿子相关评价是什么？',
        datasetIds: ['dataset_1']
      })
    );
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: autoFilterJson })
    );
    expect(result.nodeResponse?.collectionFilterMatch).toMatchObject({
      mode: 'auto',
      filterTime: 0.25,
      conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
    });
    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: '68ad85a7463006c963799a43',
          inputTokens: 10,
          outputTokens: 8
        })
      ])
    );
  });

  it('reads the automatic tag filter catalog from the native datasets only', async () => {
    isProVersionMock.mockReturnValue(true);
    // 外部库没有本地标签目录：抽取只按原生库读取，避免对外部库的空目录查询。
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'native_1', type: DatasetTypeEnum.dataset, vectorModel: 'embedding-model' },
      { _id: 'ext_1', type: DatasetTypeEnum.externalDataset }
    ]);
    extractMetadataFilterMock.mockResolvedValue({
      value: { logic: 'AND', mode: 'auto', conditions: [] },
      filter: '{"tags":{"$and":[]}}',
      requestId: 'req-auto-native',
      seconds: 0.2,
      usage: {
        inputTokens: 10,
        outputTokens: 8,
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'native_1',
            name: 'Native 1',
            vectorModel: { model: 'embedding-model' }
          },
          {
            datasetId: 'ext_1',
            name: 'External 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(extractMetadataFilterMock).toHaveBeenCalledTimes(1);
    expect(extractMetadataFilterMock).toHaveBeenCalledWith(
      expect.objectContaining({ datasetIds: ['native_1'] })
    );
  });

  it('skips the automatic tag filter extraction when only external datasets are selected', async () => {
    isProVersionMock.mockReturnValue(true);
    // 只选外部库时没有本地标签目录：不加载标签模型，也不发起抽取。
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'ext_1', type: DatasetTypeEnum.externalDataset }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'ext_1',
            name: 'External 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(extractMetadataFilterMock).not.toHaveBeenCalled();
    // 自动标记不是静态过滤条件：不下发给召回侧，避免被记成「有过滤」。
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: undefined })
    );
  });

  it('skips extraction when auto filter is explicitly closed (open:false)', async () => {
    isProVersionMock.mockReturnValue(true);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          conditions: [],
          open: false
        },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(extractMetadataFilterMock).not.toHaveBeenCalled();
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: undefined })
    );
    expect(result.nodeResponse?.collectionFilterMatch).toBeUndefined();
  });

  it('extracts automatic tag filter from stringified plugin auto markers', async () => {
    isProVersionMock.mockReturnValue(true);
    const autoFilterJson = '{"tags":{"$and":[{"文档类型":{"$eq":"同义词"}}]}}';
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
      },
      filter: autoFilterJson,
      requestId: 'req-auto-string',
      seconds: 0.3,
      usage: {
        inputTokens: 9,
        outputTokens: 5,
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: JSON.stringify({
          logic: 'AND',
          mode: 'auto',
          conditions: []
        }),
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(extractMetadataFilterMock).toHaveBeenCalledTimes(1);
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: autoFilterJson })
    );
    expect(result.nodeResponse?.collectionFilterMatch).toMatchObject({
      mode: 'auto',
      filterTime: 0.3
    });
  });

  it('settles the automatic tag filter extraction exactly once when the recall fails', async () => {
    isProVersionMock.mockReturnValue(true);
    countPromptTokensMock.mockResolvedValue(0);
    formatModelChars2PointsMock.mockImplementation(
      ({ inputTokens = 0, outputTokens = 0 }: { inputTokens?: number; outputTokens?: number }) => ({
        totalPoints: (inputTokens + outputTokens) / 100,
        modelName: 'model'
      })
    );
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"同义词"}}]}}',
      requestId: 'req-auto-fail',
      seconds: 0.25,
      usage: {
        inputTokens: 10,
        outputTokens: 8,
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockRejectedValue(new Error('external search rejected'));

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价 口感'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      userQuery: '请只查找“文档类型”标签为“同义词”的文档，洋柿子相关评价是什么？',
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(result.errorMessage).toContain('Failed to search dataset:');
    // 抽取发生在模型返回时：召回失败后仍从同一账源恰好结算一次。
    expect(result.usages).toEqual([
      expect.objectContaining({
        modelId: '68ad85a7463006c963799a43',
        inputTokens: 10,
        outputTokens: 8
      })
    ]);
  });

  it('keeps the upstream total tokens of the automatic tag filter extraction', async () => {
    isProVersionMock.mockReturnValue(true);
    countPromptTokensMock.mockResolvedValue(0);
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"同义词"}}]}}',
      requestId: 'req-auto-total',
      seconds: 0.25,
      usage: {
        inputTokens: 5,
        outputTokens: 2,
        // 上游明确给出的总 token：账单按调用明细展开，不能退回输入输出之和。
        calls: [{ inputTokens: 5, outputTokens: 2, totalTokens: 12 }],
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价 口感'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      userQuery: '请只查找“文档类型”标签为“同义词”的文档，洋柿子相关评价是什么？',
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: '68ad85a7463006c963799a43',
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 12
        })
      ])
    );
  });

  it('charges zero points for the automatic tag filter extraction when the user key is used', async () => {
    isProVersionMock.mockReturnValue(true);
    countPromptTokensMock.mockResolvedValue(0);
    formatModelChars2PointsMock.mockImplementation(
      ({ inputTokens = 0, outputTokens = 0 }: { inputTokens?: number; outputTokens?: number }) => ({
        totalPoints: (inputTokens + outputTokens) / 100,
        modelName: 'model'
      })
    );
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"同义词"}}]}}',
      requestId: 'req-auto-user-key',
      seconds: 0.25,
      usage: {
        inputTokens: 10,
        outputTokens: 8,
        usedUserOpenAIKey: true
      }
    });
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['洋柿子 评价 口感'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      userQuery: '请只查找“文档类型”标签为“同义词”的文档，洋柿子相关评价是什么？',
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset 1',
            vectorModel: { model: 'embedding-model' }
          }
        ],
        collectionFilterMatch: { logic: 'AND', mode: 'auto', conditions: [] },
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    // 用户自带 Key 时不计积分，但仍登记 token 明细。
    expect(result.usages).toEqual([
      expect.objectContaining({
        modelId: '68ad85a7463006c963799a43',
        inputTokens: 10,
        outputTokens: 8,
        totalPoints: 0
      })
    ]);
  });

  it.each([true, false])(
    'gates mapping fields and instructions with the deployment feature (%s)',
    async (enabled) => {
      const mutableServiceEnv = serviceEnv as { DATASET_SYNONYM_ENABLED: boolean };
      const previous = mutableServiceEnv.DATASET_SYNONYM_ENABLED;
      mutableServiceEnv.DATASET_SYNONYM_ENABLED = enabled;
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
            datasets: [
              {
                datasetId: 'dataset_1',
                name: 'Dataset 1',
                vectorModel: { model: 'embedding-model' }
              }
            ],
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
        mutableServiceEnv.DATASET_SYNONYM_ENABLED = previous;
      }
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    findFirstDatasetSearchVlmModelMock.mockReturnValue({
      model: 'vlm-model',
      name: 'vlm-model name',
      config: { vision: true }
    });
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValue({
      modelId: 'rerank-model',
      name: 'Rerank Model',
      config: {}
    });
    loadWorkflowDatasetResourcesMock.mockImplementation(
      async ({ datasetIds }: { datasetIds: string[] }) =>
        datasetIds.map((_id) => ({
          _id,
          vectorModel: 'embedding-model',
          vlmModel: 'vlm-model'
        }))
    );
    filterDatasetsByTmbIdMock.mockImplementation(async ({ datasetIds }) => datasetIds);
    resolveReadableCollectionIdsMock.mockResolvedValue(undefined);
    countPromptTokensMock.mockResolvedValue(100);
    createLLMResponseMock.mockResolvedValue({
      answerText: '[chunk_2]',
      requestId: 'req_chunk_selection',
      usage: {
        calls: [
          { inputTokens: 5, outputTokens: 1, cacheReadTokens: 5 },
          { inputTokens: 2, outputTokens: 1, cacheCreationTokens: 1 }
        ],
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
        calls: [
          { inputTokens: 8, outputTokens: 3, cacheReadTokens: 8 },
          { inputTokens: 2, outputTokens: 2, cacheCreationTokens: 3 }
        ],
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
          moduleName: 'account_usage:dataset_chunk_selection',
          inputTokens: 5,
          outputTokens: 1,
          totalPoints: 0
        }),
        expect.objectContaining({
          moduleName: 'account_usage:dataset_chunk_selection',
          inputTokens: 2,
          outputTokens: 1,
          totalPoints: 0.09
        }),
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          inputTokens: 8,
          outputTokens: 3,
          totalPoints: 0
        }),
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          inputTokens: 2,
          outputTokens: 2,
          totalPoints: 0.15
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
    expect(loadWorkflowDatasetResourcesMock).not.toHaveBeenCalled();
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

  const createAgentMultiEmbeddingTestCatalog = () => {
    const embedA: EmbeddingModelDataType = {
      modelId: 'embed-a',
      model: 'bge-m3',
      name: 'Embedding Model',
      provider: 'OpenAI',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { defaultToken: 512, maxToken: 8192, weight: 1 }
    };
    const embedB: EmbeddingModelDataType = {
      modelId: 'embed-b',
      model: 'text-embedding-3',
      name: 'Text Embedding 3',
      provider: 'OpenAI',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { defaultToken: 512, maxToken: 8192, weight: 1 }
    };
    const embedDisabled: EmbeddingModelDataType = {
      modelId: 'embed-disabled',
      model: 'disabled-embed',
      name: 'Disabled Embed',
      provider: 'OpenAI',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system,
      isActive: false,
      config: { defaultToken: 512, maxToken: 8192, weight: 1 }
    };
    const defaultRerank: RerankModelDataType = {
      modelId: 'rerank-model',
      model: 'bge-reranker',
      name: 'Rerank Model',
      provider: 'Cohere',
      type: ModelTypeEnum.rerank,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: {}
    };
    const modelHandle = createModelHandle({
      models: [embedA, embedB, embedDisabled, defaultRerank],
      configuredDefaultModelIds: {
        embedding: embedA.modelId,
        rerank: defaultRerank.modelId
      },
      revision: 1,
      version: 'test-agent-multi-embedding'
    });
    return { embedA, embedB, embedDisabled, defaultRerank, modelHandle };
  };

  it('auto-enables default rerank and bills each embedding model separately in multi-embedding agent search', async () => {
    countPromptTokensMock.mockResolvedValue(0);
    const { embedA, embedB, defaultRerank, modelHandle } = createAgentMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(defaultRerank);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedB.modelId, vectorModel: embedB.model }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 25,
      embeddingUsages: [
        { model: embedA, inputTokens: 10 },
        { model: embedB, inputTokens: 15 }
      ],
      reRankInputTokens: 20,
      usingSimilarityFilter: true,
      usingReRank: true
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['cross-model query'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'KB 1',
            vectorModel: { modelId: embedA.modelId, model: embedA.model }
          },
          {
            datasetId: 'dataset_2',
            name: 'KB 2',
            vectorModel: { modelId: embedB.modelId, model: embedB.model }
          }
        ],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        usingReRank: true,
        isAutoReRank: true,
        rerankWeight: 1,
        datasetModels: [
          { datasetId: 'dataset_1', model: embedA },
          { datasetId: 'dataset_2', model: embedB }
        ]
      })
    );
    expect(result.usages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ modelId: 'embed-a', inputTokens: 10 }),
        expect.objectContaining({ modelId: 'embed-b', inputTokens: 15 }),
        expect.objectContaining({
          moduleName: 'account_usage:rerank',
          modelId: 'rerank-model',
          inputTokens: 20
        })
      ])
    );
    expect(result.nodeResponse).toMatchObject({
      embeddingModel: 'Embedding Model, Text Embedding 3',
      embeddingTokens: 25,
      searchUsingReRank: true,
      rerankModel: 'Rerank Model',
      rerankWeight: 1,
      reRankInputTokens: 20
    });
  });

  it('passes isAutoReRank=true in mixedRecall multi-embedding agent search and omits similarity when usingSimilarityFilter is false', async () => {
    countPromptTokensMock.mockResolvedValue(0);
    const { embedA, embedB, defaultRerank, modelHandle } = createAgentMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(defaultRerank);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedB.modelId, vectorModel: embedB.model }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 25,
      embeddingUsages: [
        { model: embedA, inputTokens: 10 },
        { model: embedB, inputTokens: 15 }
      ],
      reRankInputTokens: 20,
      usingSimilarityFilter: false,
      usingReRank: true
    });

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['cross-model mixed query'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'KB 1',
            vectorModel: { modelId: embedA.modelId, model: embedA.model }
          },
          {
            datasetId: 'dataset_2',
            name: 'KB 2',
            vectorModel: { modelId: embedB.modelId, model: embedB.model }
          }
        ],
        limit: 5000,
        searchMode: DatasetSearchModeEnum.mixedRecall,
        similarity: 0.99,
        usingReRank: false,
        rerankCandidateNum: 10
      }
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        searchMode: DatasetSearchModeEnum.mixedRecall,
        usingReRank: true,
        isAutoReRank: true,
        rerankWeight: 1,
        rerankCandidateNum: undefined
      })
    );
    expect(result.nodeResponse).toMatchObject({
      searchUsingReRank: true,
      rerankModel: 'Rerank Model',
      rerankWeight: 1,
      similarity: undefined
    });
  });

  it('propagates isAnonymousVisitor to loadWorkflowAutoRerankModelResource in agent dataset search', async () => {
    countPromptTokensMock.mockResolvedValue(0);
    const { embedA, embedB, modelHandle } = createAgentMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedB.modelId, vectorModel: embedB.model }
    ]);
    loadWorkflowAutoRerankModelResourceMock.mockRejectedValueOnce(
      new Error('dataset:search_default_rerank_unauthorized')
    );

    const result = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['anonymous agent query'] }),
      teamId: 'team_1',
      tmbId: 'owner_tmb',
      isAnonymousVisitor: true,
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'KB 1',
            vectorModel: { modelId: embedA.modelId, model: embedA.model }
          },
          {
            datasetId: 'dataset_2',
            name: 'KB 2',
            vectorModel: { modelId: embedB.modelId, model: embedB.model }
          }
        ],
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        similarity: 0.4,
        usingReRank: false
      }
    });

    expect(loadWorkflowAutoRerankModelResourceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appTeamId: 'team_1',
        userInfo: { teamId: 'team_1', tmbId: 'owner_tmb', isAnonymousVisitor: true }
      })
    );
    expect(result.errorMessage).toContain('Failed to search dataset:');
    expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
  });

  it('allows fullTextRecall with a disabled secondary dataset embedding model while blocking embedding/mixedRecall, skips auto-rerank for pure-image, and settles billed usage once when aborted', async () => {
    countPromptTokensMock.mockResolvedValue(0);
    const { embedA, embedB, embedDisabled, modelHandle } = createAgentMultiEmbeddingTestCatalog();
    const datasetPair = [
      {
        datasetId: 'dataset_1',
        name: 'KB 1',
        vectorModel: { modelId: embedA.modelId, model: embedA.model }
      },
      {
        datasetId: 'dataset_2',
        name: 'KB 2',
        vectorModel: { modelId: embedB.modelId, model: embedB.model }
      }
    ];

    // 1. 第 2 个知识库的向量模型停用：embedding 与 mixedRecall 提前报错阻断，不调用 defaultSearchDatasetData。
    for (const mode of [DatasetSearchModeEnum.embedding, DatasetSearchModeEnum.mixedRecall]) {
      defaultSearchDatasetDataMock.mockClear();
      getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
      loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
        { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
        { _id: 'dataset_2', vectorModelId: embedDisabled.modelId, vectorModel: embedDisabled.model }
      ]);
      const disabledResult = await dispatchAgentDatasetSearch({
        args: JSON.stringify({ query: ['keyword'] }),
        teamId: 'team_1',
        tmbId: 'tmb_1',
        llmModel: llmModelData('gpt-main'),
        datasetParams: {
          datasets: datasetPair,
          similarity: 0.4,
          limit: 5000,
          searchMode: mode,
          usingReRank: false
        }
      });
      expect(disabledResult.errorMessage).toContain('Failed to search dataset:');
      expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
    }

    // 2. 第 2 个知识库的向量模型停用：fullTextRecall 顺利进入召回且不触发自动重排。
    loadWorkflowAutoRerankModelResourceMock.mockClear();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedDisabled.modelId, vectorModel: embedDisabled.model }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    const fullTextRes = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['keyword'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: datasetPair,
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false
      }
    });
    expect(fullTextRes.errorMessage).toBeUndefined();
    expect(loadWorkflowAutoRerankModelResourceMock).not.toHaveBeenCalled();
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: ['dataset_1', 'dataset_2'],
        model: embedA,
        datasetModels: undefined,
        searchMode: DatasetSearchModeEnum.fullTextRecall
      })
    );
    expect(fullTextRes.nodeResponse).toMatchObject({
      embeddingModel: embedA.name,
      searchMode: DatasetSearchModeEnum.fullTextRecall
    });

    // 3. 纯图片查询不触发自动文本重排
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedB.modelId, vectorModel: embedB.model }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 5,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['https://example.com/only-image.png'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: datasetPair,
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });
    expect(loadWorkflowAutoRerankModelResourceMock).not.toHaveBeenCalled();

    // 4. 中途 stopSignal 取消：仅结算已消耗的 embedding usage 一次
    const stopController = new AbortController();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId, vectorModel: embedA.model },
      { _id: 'dataset_2', vectorModelId: embedB.modelId, vectorModel: embedB.model }
    ]);
    defaultSearchDatasetDataMock.mockImplementationOnce(async () => {
      stopController.abort('cancelled');
      return {
        searchRes: [],
        embeddingTokens: 11,
        embeddingUsages: [{ model: embedA, inputTokens: 11 }],
        reRankInputTokens: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      };
    });
    const stoppedRes = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['abort test'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      stopSignal: stopController.signal,
      datasetParams: {
        datasets: datasetPair,
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });
    expect(stoppedRes.usages).toEqual([
      expect.objectContaining({ modelId: 'embed-a', inputTokens: 11 })
    ]);
  });

  it('settles completed embedding usage once when external recall fails', async () => {
    const {
      embedA,
      defaultRerank: rerankModel,
      modelHandle
    } = createAgentMultiEmbeddingTestCatalog();
    formatModelChars2PointsMock.mockImplementation(({ inputTokens }: { inputTokens: number }) => ({
      totalPoints: inputTokens,
      modelName: 'model'
    }));

    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      {
        _id: 'native_1',
        type: 'dataset',
        vectorModelId: embedA.modelId,
        vectorModel: embedA.model
      },
      { _id: 'ext_1', type: 'externalDataset' }
    ]);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(rerankModel);
    defaultSearchDatasetDataMock.mockImplementationOnce(async (props) => {
      props.onStageUsage?.({
        embeddingUsages: [{ model: embedA, inputTokens: 45 }]
      });
      throw new Error('external search rejected');
    });

    const failedRes = await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['hybrid failure'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'native_1',
            name: 'Native KB',
            type: DatasetTypeEnum.dataset,
            vectorModel: { model: embedA.model }
          },
          {
            datasetId: 'ext_1',
            name: 'External KB',
            type: DatasetTypeEnum.externalDataset,
            vectorModel: { model: '' }
          }
        ],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false
      }
    });

    expect(failedRes.errorMessage).toContain('external search rejected');
    expect(failedRes.usages).toEqual([
      expect.objectContaining({ modelId: 'embed-a', inputTokens: 45 })
    ]);
  });

  it('keeps the Agent collection filter local', async () => {
    const { modelHandle } = createAgentMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'ext_1', type: 'externalDataset' }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const explicitFilter = JSON.stringify({ tags: { $and: ['finance'] } });
    await dispatchAgentDatasetSearch({
      args: JSON.stringify({ query: ['filter check'] }),
      teamId: 'team_1',
      tmbId: 'tmb_1',
      llmModel: llmModelData('gpt-main'),
      datasetParams: {
        datasets: [
          {
            datasetId: 'ext_1',
            name: 'External KB',
            type: DatasetTypeEnum.externalDataset,
            vectorModel: { model: '' }
          }
        ],
        similarity: 0.4,
        limit: 5000,
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        collectionFilterMatch: explicitFilter
      }
    });

    const lastCall = defaultSearchDatasetDataMock.mock.calls.at(-1)?.[0];
    expect(lastCall?.collectionFilterMatch).toContain('finance');
    expect(lastCall).not.toHaveProperty('externalFilter');
  });
});

import { serviceEnv } from '../../../../../../../env';
import { getDatasetSearchToolResponsePrompt } from '@fastgpt/global/core/ai/prompt/dataset.const';
