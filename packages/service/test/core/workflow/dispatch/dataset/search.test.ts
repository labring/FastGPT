import type { DefaultSearchDatasetDataProps } from '@fastgpt/service/core/dataset/search/type';
import { reportSearchUsage } from './search.fixture';
import { createDatasetSearchDispatchProps, createSelectedDataset } from './searchDispatch.fixture';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  EmbeddingModelDataType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { DatasetEntityType } from '@fastgpt/global/core/dataset/type';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import { WorkflowResourceError } from '@fastgpt/service/core/workflow/resource/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as modelGetters from '../../../../../core/ai/model/catalog/service';
import { runInTestWorkflowContext } from '../context/fixtures';

const {
  defaultSearchDatasetDataMock,
  loadWorkflowDatasetResourcesMock,
  loadWorkflowAutoRerankModelResourceMock,
  loadWorkflowModelResourceMock,
  listActiveDatasetsByIdsMock,
  findFirstDatasetSearchVlmModelMock,
  formatModelChars2PointsMock,
  getTeamModelHandleOverrideMock,
  usagePushMock,
  extractMetadataFilterMock,
  isProVersionMock,
  mockLogger,
  mockSystemModelHandle
} = vi.hoisted(() => {
  const getDefaultModelData = vi.fn();
  const getEmbeddingModelData = vi.fn(() => ({
    modelId: '68ad85a7463006c963799a01',
    model: 'embedding-model',
    name: 'Embedding Model',
    type: 'embedding',
    config: {}
  }));
  const getLLMModelData = vi.fn(() => ({
    modelId: '68ad85a7463006c963799a02',
    model: 'gpt-query',
    name: 'gpt-query name',
    type: 'llm',
    config: {}
  }));
  const getRerankModelData = vi.fn<() => Partial<RerankModelDataType> | undefined>(() => undefined);
  const getVlmModelData = vi.fn(() => ({
    modelId: '68ad85a7463006c963799a03',
    model: 'vision-model',
    name: 'gpt-vision name',
    type: 'llm',
    config: { vision: true }
  }));
  const getModelData = vi.fn(
    (
      reference: { modelId?: string; model?: string },
      options?: { type?: string; vision?: boolean }
    ) => {
      if (options?.vision) return getVlmModelData();
      if (options?.type === 'rerank') return getRerankModelData();
      if (options?.type === 'embedding') return getEmbeddingModelData();
      return getLLMModelData();
    }
  );
  const getOptionalVlmModelData = vi.fn(
    ({ modelId, model }: { modelId?: string; model?: string }) =>
      modelId || model
        ? {
            modelId: '68ad85a7463006c963799a03',
            model: 'vision-model',
            name: 'gpt-vision name',
            type: 'llm',
            config: { vision: true }
          }
        : undefined
  );

  return {
    defaultSearchDatasetDataMock: vi.fn(),
    loadWorkflowDatasetResourcesMock: vi.fn(),
    loadWorkflowAutoRerankModelResourceMock: vi.fn(),
    loadWorkflowModelResourceMock: vi.fn(),
    listActiveDatasetsByIdsMock: vi.fn(),
    findFirstDatasetSearchVlmModelMock: vi.fn(),
    formatModelChars2PointsMock: vi.fn(),
    getTeamModelHandleOverrideMock: vi.fn(),
    usagePushMock: vi.fn(),
    extractMetadataFilterMock: vi.fn(),
    isProVersionMock: vi.fn(() => false),
    mockLogger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    },
    mockSystemModelHandle: {
      getDefaultModelData,
      getEmbeddingModelData,
      getLLMModelData,
      getRerankModelData,
      getModelData,
      getVlmModelData,
      getOptionalVlmModelData
    }
  };
});

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => mockLogger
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

vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>();
  return {
    ...actual,
    loadWorkflowDatasetResources: loadWorkflowDatasetResourcesMock,
    loadWorkflowAutoRerankModelResource: loadWorkflowAutoRerankModelResourceMock,
    loadWorkflowModelResource: async (
      args: Parameters<typeof actual.loadWorkflowModelResource>[0]
    ) => (await loadWorkflowModelResourceMock(args)) ?? actual.loadWorkflowModelResource(args)
  };
});

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: {
      listActiveByIds: listActiveDatasetsByIdsMock
    }
  });
});

vi.mock('@fastgpt/service/core/dataset/utils', () => ({
  filterDatasetsByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => mockSystemModelHandle,
  getTeamModelHandle: async (params?: { teamId?: string }) =>
    (await getTeamModelHandleOverrideMock(params)) ?? mockSystemModelHandle
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: formatModelChars2PointsMock
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
}));

import {
  dispatchDatasetSearch as dispatchDatasetSearchWithoutContext,
  isDatasetResourceMissingError
} from '../../../../../core/workflow/dispatch/dataset/search';
import { serviceEnv } from '../../../../../env';
const dispatchDatasetSearch: typeof dispatchDatasetSearchWithoutContext = (props) =>
  runInTestWorkflowContext(() => dispatchDatasetSearchWithoutContext(props));

describe('dispatchDatasetSearch', () => {
  const runSearch = (params: Record<string, unknown> = {}, nodeSummary = createNodeSummary()) =>
    runInTestWorkflowContext(() =>
      dispatchDatasetSearch({
        runningAppInfo: { teamId: 'team_1' },
        runningUserInfo: { tmbId: 'tmb_1' },
        externalProvider: {},
        histories: [],
        node: { name: 'Dataset Search' },
        params: { datasets: [{ datasetId: 'dataset_1' }], userChatInput: 'question', ...params },
        nodeSummary,
        usagePush: usagePushMock
      } as any)
    );

  /** 保留真实资源加载和快照判断，仅替换数据库查询，验证错误分类的完整路径。 */
  const runSnapshotSearch = async () => {
    const { loadWorkflowDatasetResources } = await vi.importActual<
      typeof import('@fastgpt/service/core/workflow/resource/service')
    >('@fastgpt/service/core/workflow/resource/service');
    loadWorkflowDatasetResourcesMock.mockImplementationOnce(loadWorkflowDatasetResources);

    return runWithContext(
      {
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),

        mcpClientMemory: {},
        resourceContext: createWorkflowResourceContext({
          resources: [{ type: 'dataset', id: 'dataset_1' }],
          teamId: 'team_1'
        })
      },
      () => runSearch()
    );
  };

  it('preserves mappings across quoteQA, node response and tool cites', async () => {
    const rawRecall = {
      id: 'chunk',
      q: 'alias',
      a: '',
      sourceName: 'source'
    };
    const quote = {
      ...rawRecall,
      synonymMappings: { alias: 'standard' }
    };
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [quote],
      retrievalResults: [rawRecall],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingReRank: false
    });
    const mutableServiceEnv = serviceEnv as { DATASET_SYNONYM_ENABLED: boolean };
    const previous = mutableServiceEnv.DATASET_SYNONYM_ENABLED;
    mutableServiceEnv.DATASET_SYNONYM_ENABLED = true;
    let result;
    try {
      result = await runSearch();
    } finally {
      mutableServiceEnv.DATASET_SYNONYM_ENABLED = previous;
    }
    expect(pushTrack.datasetSearch).toHaveBeenCalledExactlyOnceWith({
      teamId: 'team_1',
      datasetIds: ['dataset_1']
    });
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ metadataFilterEnabled: false })
    );
    expect(result.data?.quoteQA[0]).toMatchObject(quote);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.quoteList?.[0]).toMatchObject(quote);
    expect(
      result[DispatchNodeResponseKeyEnum.nodeResponse]?.retrievalResults?.[0]
    ).not.toHaveProperty('synonymMappings');
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toMatchObject({
      cites: [{ synonymMappings: { alias: 'standard' } }]
    });
  });

  it('executes and bills the fallback auxiliary models when configured models are unavailable', async () => {
    mockSystemModelHandle.getLLMModelData.mockImplementationOnce(() => {
      throw new UserError(ModelErrEnum.unExist);
    });
    mockSystemModelHandle.getRerankModelData.mockImplementationOnce(() => {
      throw new UserError(ModelErrEnum.unConfigured);
    });
    mockSystemModelHandle.getDefaultModelData.mockImplementation((slot: string) => ({
      modelId: `fallback-${slot}`,
      model: `fallback-${slot}`,
      name: `Fallback ${slot}`,
      type: slot,
      config: {}
    }));
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 10,
      usingReRank: true,
      queryExtensionResult: {
        inputTokens: 3,
        outputTokens: 2,
        embeddingTokens: 0,
        requestId: 'fallback-request',
        seconds: 0,
        query: 'expanded'
      }
    });
    const nodeSummary = createNodeSummary();
    const result = await runSearch(
      {
        usingReRank: true,
        rerankCandidateNum: 30,
        datasetSearchUsingExtensionQuery: true,
        datasetSearchExtensionModelId: 'deleted'
      },
      nodeSummary
    );

    expect(nodeSummary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
    expect(result.error).toBeUndefined();
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        rerankCandidateNum: 30,
        rerankModel: expect.objectContaining({ modelId: 'fallback-rerank' }),
        datasetSearchExtensionModel: expect.objectContaining({ modelId: 'fallback-llm' })
      })
    );
    expect(usagePushMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ modelId: 'fallback-rerank' }),
        expect.objectContaining({ modelId: 'fallback-llm' })
      ])
    );
  });

  it('still fails immediately when the embedding model is unavailable', async () => {
    mockSystemModelHandle.getEmbeddingModelData.mockImplementationOnce(() => {
      throw new UserError(ModelErrEnum.unExist);
    });
    const result = await runSearch({ usingReRank: true, datasetSearchUsingExtensionQuery: true });
    expect(result.rawError).toBeDefined();
    expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
    expect(mockSystemModelHandle.getDefaultModelData).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    isProVersionMock.mockReset().mockReturnValue(false);
    extractMetadataFilterMock.mockReset();
    loadWorkflowModelResourceMock.mockReset();
    findFirstDatasetSearchVlmModelMock.mockReturnValue({
      modelId: '68ad85a7463006c963799a03',
      model: 'vision-model',
      name: 'gpt-vision name',
      type: 'llm',
      config: { vision: true }
    });
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValue(undefined);
    loadWorkflowDatasetResourcesMock.mockResolvedValue([
      {
        _id: 'dataset_1',
        vectorModel: 'embedding-model',
        vlmModel: 'gpt-vision'
      }
    ]);
    formatModelChars2PointsMock.mockImplementation(
      ({
        model,
        inputTokens = 0,
        outputTokens = 0
      }: {
        model?: string | { model: string; name: string };
        inputTokens?: number;
        outputTokens?: number;
      }) => ({
        modelName: typeof model === 'string' ? `${model || 'unknown'} name` : model?.name,
        totalPoints: (inputTokens + outputTokens) / 100
      })
    );
  });

  it('continues text search when all selected VLM models are unusable', async () => {
    findFirstDatasetSearchVlmModelMock.mockReturnValue(undefined);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingReRank: false
    });
    const result = await dispatchDatasetSearch({
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {},
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'first' }, { datasetId: 'second' }],
        userChatInput: 'question'
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any);
    expect(findFirstDatasetSearchVlmModelMock).toHaveBeenCalledWith(
      [{ _id: 'dataset_1', vectorModel: 'embedding-model', vlmModel: 'gpt-vision' }],
      await modelGetters.getSystemModelHandle()
    );
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ vlmModel: undefined })
    );
    expect(result.error).toBeUndefined();
    expect(result.data?.quoteQA).toEqual([]);
  });

  it('passes collectionFilterMatch directly to defaultSearchDatasetData', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    const props = {
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {},
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        userChatInput: 'query',
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        datasetSearchUsingExtensionQuery: false,
        collectionFilterMatch: '{"tags":{"$and":["legacy"]}}'
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any;

    await dispatchDatasetSearch(props);

    expect(defaultSearchDatasetDataMock.mock.calls[0][0]).toMatchObject({
      collectionFilterMatch: '{"tags":{"$and":["legacy"]}}'
    });
  });

  it('extracts and bills automatic tag filters from stringified auto markers', async () => {
    isProVersionMock.mockReturnValue(true);
    loadWorkflowModelResourceMock.mockResolvedValue({
      modelId: '68ad85a7463006c963799a02',
      model: 'gpt-query',
      name: 'gpt-query name',
      type: 'llm',
      config: {}
    });
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '宁夏旅游' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"宁夏旅游"}}]}}',
      requestId: 'req-auto-wf',
      seconds: 0.4,
      usage: {
        inputTokens: 20,
        outputTokens: 10,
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

    const result = await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    expect(loadWorkflowModelResourceMock).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'tag-model-1' })
    );
    expect(extractMetadataFilterMock).toHaveBeenCalledTimes(1);
    expect(extractMetadataFilterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'query',
        datasetIds: ['dataset_1'],
        teamId: 'team_1'
      })
    );
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionFilterMatch: '{"tags":{"$and":[{"文档类型":{"$eq":"宁夏旅游"}}]}}'
      })
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.collectionFilterMatch).toMatchObject({
      mode: 'auto',
      filterTime: 0.4,
      conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '宁夏旅游' }]
    });
    const pushedUsages = usagePushMock.mock.calls.flatMap(([usages]) => usages);
    expect(pushedUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: '68ad85a7463006c963799a02',
          inputTokens: 20,
          outputTokens: 10
        })
      ])
    );
  });

  it('reads the automatic tag filter catalog from the native datasets only', async () => {
    isProVersionMock.mockReturnValue(true);
    // 外部库没有本地标签目录：抽取只按原生库读取，避免对外部库的空目录查询。
    // 原生库 + 外部库混选：模型解析会走默认重排模型，缺失时报错，这里补上重排模型。
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce({
      modelId: 'rerank-default',
      model: 'bge-reranker',
      name: 'Default Reranker',
      provider: 'Cohere',
      type: ModelTypeEnum.rerank,
      scope: ModelScopeEnum.system,
      isActive: true,
      config: {}
    });
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      {
        _id: 'native_1',
        type: DatasetTypeEnum.dataset,
        vectorModel: 'embedding-model',
        vlmModel: 'gpt-vision'
      },
      { _id: 'ext_1', type: DatasetTypeEnum.externalDataset }
    ]);
    loadWorkflowModelResourceMock.mockResolvedValue({
      modelId: '68ad85a7463006c963799a02',
      model: 'gpt-query',
      name: 'gpt-query name',
      type: 'llm',
      config: {}
    });
    extractMetadataFilterMock.mockResolvedValue({
      value: { logic: 'AND', mode: 'auto', conditions: [] },
      filter: '{"tags":{"$and":[]}}',
      requestId: 'req-auto-native',
      seconds: 0.2,
      usage: {
        inputTokens: 10,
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

    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [
            createSelectedDataset({ datasetId: 'native_1' }),
            createSelectedDataset({ datasetId: 'ext_1' })
          ],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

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

    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset({ datasetId: 'ext_1' })],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    expect(loadWorkflowModelResourceMock).not.toHaveBeenCalled();
    expect(extractMetadataFilterMock).not.toHaveBeenCalled();
  });

  it('skips the automatic tag filter extraction when the query has no text', async () => {
    isProVersionMock.mockReturnValue(true);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    // 纯图片检索没有可抽取的文本问题：不加载标签模型，也不发起抽取。
    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: '',
          [NodeInputKeyEnum.datasetSearchInput]: ['https://files.example.com/query.png'],
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    expect(loadWorkflowModelResourceMock).not.toHaveBeenCalled();
    expect(extractMetadataFilterMock).not.toHaveBeenCalled();
    // 自动标记不是静态过滤条件：不下发给召回侧，避免被记成「有过滤」。
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: undefined })
    );
  });

  it('skips automatic tag filter extraction when auto mode is closed (open:false)', async () => {
    isProVersionMock.mockReturnValue(true);
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: {
            logic: 'AND',
            mode: 'auto',
            conditions: [],
            open: false
          },
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    expect(extractMetadataFilterMock).not.toHaveBeenCalled();
    expect(loadWorkflowModelResourceMock).not.toHaveBeenCalled();
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ collectionFilterMatch: undefined })
    );
  });

  it('settles the automatic tag filter extraction exactly once when the recall fails', async () => {
    isProVersionMock.mockReturnValue(true);
    loadWorkflowModelResourceMock.mockResolvedValue({
      modelId: '68ad85a7463006c963799a02',
      model: 'gpt-query',
      name: 'gpt-query name',
      type: 'llm',
      config: {}
    });
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '宁夏旅游' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"宁夏旅游"}}]}}',
      requestId: 'req-auto-fail',
      seconds: 0.4,
      usage: {
        inputTokens: 20,
        outputTokens: 10,
        usedUserOpenAIKey: false
      }
    });
    defaultSearchDatasetDataMock.mockRejectedValue(new Error('recall failed'));

    usagePushMock.mockClear();
    const result = await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toContain('recall failed');
    // 抽取发生在模型返回时：召回失败后仍从同一账源恰好结算一次。
    expect(usagePushMock).toHaveBeenCalledTimes(1);
    const pushedUsages = usagePushMock.mock.calls.flatMap(([usages]) => usages);
    expect(pushedUsages).toEqual([
      expect.objectContaining({
        modelId: '68ad85a7463006c963799a02',
        inputTokens: 20,
        outputTokens: 10
      })
    ]);
  });

  it('charges zero points for the automatic tag filter extraction when the user key is used', async () => {
    isProVersionMock.mockReturnValue(true);
    loadWorkflowModelResourceMock.mockResolvedValue({
      modelId: '68ad85a7463006c963799a02',
      model: 'gpt-query',
      name: 'gpt-query name',
      type: 'llm',
      config: {}
    });
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '宁夏旅游' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"宁夏旅游"}}]}}',
      requestId: 'req-auto-user-key',
      seconds: 0.4,
      usage: {
        inputTokens: 20,
        outputTokens: 10,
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

    usagePushMock.mockClear();
    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    // 用户自带 Key 时不计积分，但仍登记 token 明细。
    const pushedUsages = usagePushMock.mock.calls.flatMap(([usages]) => usages);
    expect(pushedUsages).toEqual([
      expect.objectContaining({
        modelId: '68ad85a7463006c963799a02',
        inputTokens: 20,
        outputTokens: 10,
        totalPoints: 0
      })
    ]);
  });

  it('keeps the upstream total tokens of the automatic tag filter extraction', async () => {
    isProVersionMock.mockReturnValue(true);
    loadWorkflowModelResourceMock.mockResolvedValue({
      modelId: '68ad85a7463006c963799a02',
      model: 'gpt-query',
      name: 'gpt-query name',
      type: 'llm',
      config: {}
    });
    extractMetadataFilterMock.mockResolvedValue({
      value: {
        logic: 'AND',
        mode: 'auto',
        conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '宁夏旅游' }]
      },
      filter: '{"tags":{"$and":[{"文档类型":{"$eq":"宁夏旅游"}}]}}',
      requestId: 'req-auto-total',
      seconds: 0.4,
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

    usagePushMock.mockClear();
    await dispatchDatasetSearch(
      createDatasetSearchDispatchProps({
        params: {
          [NodeInputKeyEnum.datasetSelectList]: [createSelectedDataset()],
          [NodeInputKeyEnum.userChatInput]: 'query',
          [NodeInputKeyEnum.collectionFilterMatch]: JSON.stringify({
            logic: 'AND',
            mode: 'auto',
            conditions: []
          }),
          [NodeInputKeyEnum.collectionFilterModelId]: 'tag-model-1'
        },
        usagePush: usagePushMock
      })
    );

    const pushedUsages = usagePushMock.mock.calls.flatMap(([usages]) => usages);
    expect(pushedUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: '68ad85a7463006c963799a02',
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 12
        })
      ])
    );
  });

  it('adds query extension as a child node response of dataset search', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [
        {
          id: 'chunk_1',
          q: 'question',
          a: 'answer',
          sourceName: 'doc.md'
        }
      ],
      embeddingTokens: 20,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      queryExtensionResult: {
        llmModel: 'gpt-query',
        requestId: 'req_query_extension',
        seconds: 1.2,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 12,
        cacheCreationTokens: 4,
        usedUserOpenAIKey: false,
        embeddingModel: 'embedding-query',
        embeddingTokens: 6,
        query: 'origin\nexpanded'
      }
    });

    const result = await dispatchDatasetSearch({
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {},
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        userChatInput: 'origin',
        authTmbId: false,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        datasetSearchUsingExtensionQuery: true
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any);

    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse).not.toHaveProperty('queryExtensionResult');
    expect(nodeResponse?.childrenResponses).toEqual([
      expect.objectContaining({
        id: 'req_query_extension',
        nodeId: 'req_query_extension',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        moduleName: 'common:core.module.template.Query extension',
        moduleLogo: 'core/workflow/template/datasetSearch',
        runningTime: 1.2,
        model: 'gpt-query name',
        llmRequestIds: ['req_query_extension'],
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 12,
        cacheCreationTokens: 4,
        totalPoints: 0.15,
        textOutput: 'origin\nexpanded'
      })
    ]);
    expect(
      (nodeResponse as { childTotalPoints?: number } | undefined)?.childTotalPoints
    ).toBeUndefined();
    expect(nodeResponse?.totalPoints).toBeCloseTo(0.26);
    expect(usagePushMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          totalPoints: 0.15
        })
      ])
    );
  });

  it('sets query extension LLM points to zero only when external OpenAI key is valid', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 20,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      queryExtensionResult: {
        llmModel: 'gpt-query',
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

    const result = await dispatchDatasetSearch({
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {
        openaiAccount: {
          key: 'user-key'
        }
      },
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        userChatInput: 'origin',
        authTmbId: false,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        datasetSearchUsingExtensionQuery: true
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any);

    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse?.childrenResponses?.[0]).toMatchObject({
      totalPoints: 0,
      llmRequestIds: ['req_query_extension']
    });
    expect(usagePushMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'common:core.module.template.Query extension',
          totalPoints: 0
        }),
        expect.objectContaining({
          moduleName: 'account_usage:ai.query_extension_embedding',
          totalPoints: 0.06
        })
      ])
    );
  });

  it('adds image caption request ids and skips platform points when external OpenAI key is used', async () => {
    const userKey = { key: 'user-key', baseUrl: 'https://api.example.com/v1' };
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 20,
      reRankInputTokens: 0,
      usingSimilarityFilter: true,
      usingReRank: false,
      imageCaptionResult: {
        model: 'gpt-vision',
        inputTokens: 4,
        outputTokens: 3,
        cacheReadTokens: 6,
        cacheCreationTokens: 2,
        requestIds: ['req_image_caption_1', 'req_image_caption_2'],
        seconds: 1.5,
        usedUserOpenAIKey: true,
        queries: ['red handbag', 'blue sneaker']
      }
    });

    const result = await dispatchDatasetSearch({
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {
        openaiAccount: userKey
      },
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        userChatInput: '',
        datasetSearchInput: ['https://files.example.com/query.png'],
        authTmbId: false,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        datasetSearchUsingExtensionQuery: false
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any);

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userKey,
        imageQueries: ['https://files.example.com/query.png']
      })
    );

    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse?.childrenResponses?.[0]).toMatchObject({
      id: 'req_image_caption_1',
      nodeId: 'req_image_caption_1',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      moduleName: 'chat:image_parse',
      moduleLogo: 'core/workflow/template/datasetSearch',
      runningTime: 1.5,
      model: 'gpt-vision name',
      llmRequestIds: ['req_image_caption_1', 'req_image_caption_2'],
      inputTokens: 4,
      outputTokens: 3,
      cacheReadTokens: 6,
      cacheCreationTokens: 2,
      totalPoints: 0,
      textOutput: 'red handbag\nblue sneaker'
    });
    expect(usagePushMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          moduleName: 'account_usage:image_parse',
          totalPoints: 0
        })
      ])
    );
  });

  it('uses default recall for image-only input', async () => {
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: [],
      embeddingTokens: 4,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await dispatchDatasetSearch({
      runningAppInfo: { teamId: 'team_1' },
      runningUserInfo: { tmbId: 'tmb_1' },
      externalProvider: {},
      histories: [],
      node: { name: 'Dataset Search' },
      params: {
        datasets: [{ datasetId: 'dataset_1' }],
        similarity: 0.4,
        limit: 5000,
        userChatInput: '',
        datasetSearchInput: ['https://files.example.com/query.png'],
        authTmbId: false,
        searchMode: DatasetSearchModeEnum.embedding,
        embeddingWeight: 0.5,
        usingReRank: false,
        rerankWeight: 0.5,
        datasetSearchUsingExtensionQuery: false
      },
      nodeSummary: createNodeSummary(),
      usagePush: usagePushMock
    } as any);

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        textQueries: [],
        imageQueries: ['https://files.example.com/query.png']
      })
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.datasetQueries).toEqual([
      'https://files.example.com/query.png'
    ]);
  });

  it('ignores retired search options and bills ordinary recall', async () => {
    const quotes = [{ id: 'ordinary', q: 'question', a: 'answer', sourceName: 'doc.md' }];
    defaultSearchDatasetDataMock.mockResolvedValue({
      searchRes: quotes,
      embeddingTokens: 10,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const result = await runSearch({
      datasetDeepSearch: true,
      datasetDeepSearchModelId: 'deleted-model',
      datasetDeepSearchModel: 'deleted-model',
      datasetDeepSearchMaxTimes: 3,
      datasetDeepSearchBg: 'old settings'
    });

    expect(result.error).toBeUndefined();
    expect(result.data?.quoteQA).toEqual(quotes);
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ textQueries: ['question'] })
    );
    expect((await modelGetters.getSystemModelHandle()).getModelData).not.toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'deleted-model' }),
      expect.anything()
    );
    expect(usagePushMock).toHaveBeenCalledWith([
      expect.objectContaining({ inputTokens: 10, totalPoints: 0.1 })
    ]);
  });

  describe('retrievalResults', () => {
    const recalled = [
      { id: 'recall_1', q: 'q1', a: 'a1', sourceName: 'doc1.md' },
      { id: 'recall_2', q: 'q2', a: 'a2', sourceName: 'doc2.md' }
    ];
    const reranked = [{ id: 'recall_2', q: 'q2', a: 'a2', sourceName: 'doc2.md' }];

    // searchUsingReRank 为 true 时计费分支会读取 rerankModelData，必须配置。
    const useRerankModel = () => {
      mockSystemModelHandle.getRerankModelData.mockReturnValue({
        modelId: 'rerank-model',
        model: 'rerank-model',
        name: 'Rerank Model',
        type: ModelTypeEnum.rerank,
        scope: ModelScopeEnum.system,
        isActive: true,
        config: {}
      });
    };

    it('keeps the pre-rerank candidates when rerank is on', async () => {
      await useRerankModel();
      defaultSearchDatasetDataMock.mockResolvedValue({
        searchRes: reranked,
        retrievalResults: recalled,
        embeddingTokens: 10,
        reRankInputTokens: 5,
        usingSimilarityFilter: false,
        usingReRank: true
      });

      const result = await runSearch({ usingReRank: true });
      const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];

      expect(nodeResponse?.retrievalResults?.map((item) => item.id)).toEqual([
        'recall_1',
        'recall_2'
      ]);
      // quoteList 仍是重排后的列表
      expect(nodeResponse?.quoteList?.map((item) => item.id)).toEqual(['recall_2']);
    });

    it('records whatever the recall layer produced, the layer owns the rerank gate', async () => {
      // 是否产出由检索层按 usingReRank 决定，dispatcher 只负责原样记录。
      defaultSearchDatasetDataMock.mockResolvedValue({
        searchRes: recalled,
        retrievalResults: recalled,
        embeddingTokens: 10,
        reRankInputTokens: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      });

      const result = await runSearch({ usingReRank: false });

      expect(
        result[DispatchNodeResponseKeyEnum.nodeResponse]?.retrievalResults?.map((item) => item.id)
      ).toEqual(['recall_1', 'recall_2']);
    });

    it('omits the field when the recall layer produced nothing', async () => {
      // 重排关闭或 RETRIEVAL_RESULTS_LIMIT=0 时检索层不产出该字段。
      await useRerankModel();
      defaultSearchDatasetDataMock.mockResolvedValue({
        searchRes: reranked,
        embeddingTokens: 10,
        reRankInputTokens: 5,
        usingSimilarityFilter: false,
        usingReRank: true
      });

      const result = await runSearch({ usingReRank: true });

      expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).not.toHaveProperty(
        'retrievalResults'
      );
    });
  });

  it('downgrades workflow resource errors without changing the node response', async () => {
    const error = new WorkflowResourceError('App resource is unavailable: dataset:deleted_id');
    loadWorkflowDatasetResourcesMock.mockRejectedValueOnce(error);
    const result = await runSearch();

    expect(result.rawError).toBe(error);
    expect(result).toMatchObject({
      error: { [NodeOutputKeyEnum.errorText]: error.message },
      [DispatchNodeResponseKeyEnum.nodeResponse]: { errorText: error.message },
      [DispatchNodeResponseKeyEnum.toolResponse]: { error: error.message }
    });
    expect(mockLogger.warn).toHaveBeenCalledWith('Dataset search dispatch failed', { error });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('downgrades log to warn when dataset is missing (unExistDataset)', async () => {
    listActiveDatasetsByIdsMock.mockResolvedValueOnce([]);
    const result = await runSnapshotSearch();
    expect(result.rawError).toBeDefined();
    expect(mockLogger.warn).toHaveBeenCalledWith('Dataset search dispatch failed', {
      error: DatasetErrEnum.unExist
    });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('retains logger.error when the dataset database query fails', async () => {
    const error = new Error('Mongo connection timed out');
    listActiveDatasetsByIdsMock.mockRejectedValueOnce(error);
    const result = await runSnapshotSearch();
    expect(result.rawError).toBe(error);
    expect(result.error).toEqual({ [NodeOutputKeyEnum.errorText]: error.message });
    expect(mockLogger.error).toHaveBeenCalledWith('Dataset search dispatch failed', { error });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('normalizes and deduplicates uppercase 24-hex datasetIds before downstream search', async () => {
    const datasetId = '6b23a389681a1ecb8ac18a73';
    const quote = { id: 'chunk-1', q: 'ALPHA-9112', a: '', sourceName: 'doc' };
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: datasetId, vectorModel: 'embedding-model', vlmModel: 'vision-model' }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [quote],
      embeddingTokens: 5,
      reRankInputTokens: 0,
      usingReRank: false
    });
    const result = await runSearch({
      datasets: [{ datasetId: datasetId.toUpperCase() }, { datasetId }]
    });

    expect(loadWorkflowDatasetResourcesMock).toHaveBeenCalledWith({
      datasetIds: [datasetId],
      tmbId: 'tmb_1'
    });
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: [datasetId]
      })
    );
    expect(pushTrack.datasetSearch).toHaveBeenCalledWith({
      teamId: 'team_1',
      datasetIds: [datasetId]
    });
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.quoteList).toEqual([quote]);
  });

  const createMultiEmbeddingTestCatalog = () => {
    const embedA: EmbeddingModelDataType = {
      modelId: 'embed-a',
      model: 'bge-m3',
      name: 'BGE-M3',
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
      modelId: 'rerank-default',
      model: 'bge-reranker',
      name: 'Default Reranker',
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
      version: 'test-multi-embedding'
    });
    return { embedA, embedB, embedDisabled, defaultRerank, modelHandle };
  };

  it('supports multi-embedding workflow search with auto default rerank and per-model billing', async () => {
    const { embedA, embedB, defaultRerank, modelHandle } = createMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(defaultRerank);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId },
      { _id: 'dataset_2', vectorModelId: embedB.modelId }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 30,
      embeddingUsages: [
        { model: embedA, inputTokens: 12 },
        { model: embedB, inputTokens: 18 }
      ],
      reRankInputTokens: 25,
      usingSimilarityFilter: false,
      usingReRank: true
    });

    const result = await runSearch({
      datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false,
      rerankWeight: 0.5
    });

    expect(loadWorkflowAutoRerankModelResourceMock).toHaveBeenCalledTimes(1);
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: ['dataset_1', 'dataset_2'],
        datasetModels: [
          { datasetId: 'dataset_1', model: embedA },
          { datasetId: 'dataset_2', model: embedB }
        ],
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: defaultRerank,
        rerankWeight: 1
      })
    );
    expect(usagePushMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ modelId: 'embed-a', inputTokens: 12 }),
        expect.objectContaining({ modelId: 'embed-b', inputTokens: 18 }),
        expect.objectContaining({
          moduleName: 'account_usage:rerank',
          modelId: 'rerank-default',
          inputTokens: 25
        })
      ])
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      embeddingModel: 'BGE-M3, Text Embedding 3',
      embeddingTokens: 30,
      similarity: undefined,
      searchUsingReRank: true,
      rerankModel: 'Default Reranker',
      rerankWeight: 1,
      reRankInputTokens: 25
    });
  });

  it('passes isAutoReRank=true in mixedRecall multi-embedding search and omits similarity when usingSimilarityFilter is false', async () => {
    const { embedA, embedB, defaultRerank, modelHandle } = createMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(defaultRerank);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId },
      { _id: 'dataset_2', vectorModelId: embedB.modelId }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 30,
      embeddingUsages: [
        { model: embedA, inputTokens: 12 },
        { model: embedB, inputTokens: 18 }
      ],
      reRankInputTokens: 25,
      usingSimilarityFilter: false,
      usingReRank: true
    });

    const result = await runSearch({
      datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
      searchMode: DatasetSearchModeEnum.mixedRecall,
      similarity: 0.99,
      usingReRank: false,
      rerankWeight: 0.5,
      rerankCandidateNum: 10
    });

    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        searchMode: DatasetSearchModeEnum.mixedRecall,
        usingReRank: true,
        isAutoReRank: true,
        rerankModel: defaultRerank,
        rerankWeight: 1,
        rerankCandidateNum: undefined
      })
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      searchUsingReRank: true,
      rerankModel: 'Default Reranker',
      rerankWeight: 1,
      similarity: undefined
    });
  });

  it('propagates isAnonymousVisitor to loadWorkflowAutoRerankModelResource and surfaces missing default rerank as node error', async () => {
    const { embedA, embedB, modelHandle } = createMultiEmbeddingTestCatalog();
    const createTypedDataset = (
      id: string,
      name: string,
      vectorModel: EmbeddingModelDataType
    ): DatasetEntityType => ({
      _id: id,
      teamId: 'team_1',
      tmbId: 'owner_tmb',
      type: DatasetTypeEnum.dataset,
      avatar: '',
      name,
      intro: '',
      updateTime: new Date('2026-01-01T00:00:00.000Z'),
      vectorModel: vectorModel.model,
      vectorModelId: vectorModel.modelId,
      agentModel: 'gpt-4o-mini',
      vlmModel: '',
      inheritPermission: false
    });
    const typedNode: RuntimeNodeItemType = {
      nodeId: 'node_1',
      name: 'Dataset Search',
      avatar: '',
      flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
      showStatus: false,
      isEntry: false,
      inputs: [],
      outputs: []
    };

    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      createTypedDataset('dataset_1', 'Dataset A', embedA),
      createTypedDataset('dataset_2', 'Dataset B', embedB)
    ]);
    loadWorkflowAutoRerankModelResourceMock.mockRejectedValueOnce(
      new UserError('unAuthModel', 'dataset:search_default_rerank_unauthorized')
    );

    const result = await dispatchDatasetSearch({
      timezone: 'UTC',
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app_1',
        teamId: 'team_1',
        tmbId: 'owner_tmb',
        name: 'Test App'
      },
      runningUserInfo: {
        username: 'visitor',
        teamName: 'Team 1',
        memberName: 'Visitor',
        contact: '',
        teamId: 'team_1',
        tmbId: 'owner_tmb',
        isAnonymousVisitor: true
      },
      uid: 'anon_uid_1',
      chatId: 'chat_1',
      responseChatItemId: 'item_1',
      stream: false,
      externalProvider: {},
      histories: [],
      query: [],
      node: typedNode,
      runtimeNodes: [typedNode],
      runtimeNodesMap: new Map([[typedNode.nodeId, typedNode]]),
      runtimeEdges: [],
      usagePush: usagePushMock,
      nodeSummary: createNodeSummary(),
      params: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset A',
            vectorModel: { model: embedA.model, modelId: embedA.modelId }
          },
          {
            datasetId: 'dataset_2',
            name: 'Dataset B',
            vectorModel: { model: embedB.model, modelId: embedB.modelId }
          }
        ],
        similarity: 0.4,
        limit: 5000,
        userChatInput: 'anonymous multi-embedding query',
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        collectionFilterMatch: '',
        datasetSearchUsingExtensionQuery: false,
        datasetSearchExtensionBg: ''
      }
    });

    expect(loadWorkflowAutoRerankModelResourceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        appTeamId: 'team_1',
        userInfo: expect.objectContaining({
          teamId: 'team_1',
          tmbId: 'owner_tmb',
          isAnonymousVisitor: true
        })
      })
    );
    expect(result.rawError).toMatchObject({
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });
    expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();

    // 显式开启 usingReRank 但所选重排模型已停用且系统无可用默认重排模型时，跨模型检索禁止静默降级
    const disabledRerank: RerankModelDataType = {
      modelId: '68ad85a7463006c963799a99',
      model: 'disabled-rerank',
      name: 'Disabled Reranker',
      provider: 'OpenAI',
      type: ModelTypeEnum.rerank,
      scope: ModelScopeEnum.system,
      isActive: false,
      config: {}
    };
    const noActiveRerankHandle = createModelHandle({
      models: [embedA, embedB, disabledRerank],
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'test-no-active-rerank'
    });
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(noActiveRerankHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      createTypedDataset('dataset_1', 'Dataset A', embedA),
      createTypedDataset('dataset_2', 'Dataset B', embedB)
    ]);

    const explicitDisabledResult = await dispatchDatasetSearch({
      timezone: 'UTC',
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app_1',
        teamId: 'team_1',
        tmbId: 'owner_tmb',
        name: 'Test App'
      },
      runningUserInfo: {
        username: 'member',
        teamName: 'Team 1',
        memberName: 'Member',
        contact: '',
        teamId: 'team_1',
        tmbId: 'member_tmb'
      },
      uid: 'member_uid_1',
      chatId: 'chat_1',
      responseChatItemId: 'item_2',
      stream: false,
      externalProvider: {},
      histories: [],
      query: [],
      node: typedNode,
      runtimeNodes: [typedNode],
      runtimeNodesMap: new Map([[typedNode.nodeId, typedNode]]),
      runtimeEdges: [],
      usagePush: usagePushMock,
      nodeSummary: createNodeSummary(),
      params: {
        datasets: [
          {
            datasetId: 'dataset_1',
            name: 'Dataset A',
            vectorModel: { model: embedA.model, modelId: embedA.modelId }
          },
          {
            datasetId: 'dataset_2',
            name: 'Dataset B',
            vectorModel: { model: embedB.model, modelId: embedB.modelId }
          }
        ],
        similarity: 0.4,
        limit: 5000,
        userChatInput: 'explicit disabled rerank multi-embedding query',
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankModelId: disabledRerank.modelId,
        collectionFilterMatch: '',
        datasetSearchUsingExtensionQuery: false,
        datasetSearchExtensionBg: ''
      }
    });

    expect(explicitDisabledResult.rawError).toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });
    expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
  });

  it('allows fullTextRecall when secondary dataset embedding model is disabled, while blocking embedding/mixedRecall and settling partial usage on stop', async () => {
    const { embedA, embedB, embedDisabled, modelHandle } = createMultiEmbeddingTestCatalog();

    // 1. 第 2 个知识库的向量模型停用：embedding 与 mixedRecall 必须在召回前失败。
    for (const mode of [DatasetSearchModeEnum.embedding, DatasetSearchModeEnum.mixedRecall]) {
      defaultSearchDatasetDataMock.mockClear();
      getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
      loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
        { _id: 'dataset_1', vectorModelId: embedA.modelId },
        { _id: 'dataset_2', vectorModelId: embedDisabled.modelId }
      ]);
      const disabledResult = await runSearch({
        datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
        searchMode: mode,
        usingReRank: false
      });
      expect(disabledResult.rawError).toBeInstanceOf(UserError);
      expect(defaultSearchDatasetDataMock).not.toHaveBeenCalled();
    }

    // 2. 第 2 个知识库的向量模型停用：fullTextRecall 不依赖第 2 库向量模型，应兼容进入召回且不触发自动重排。
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId },
      { _id: 'dataset_2', vectorModelId: embedDisabled.modelId }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    const fullTextResult = await runSearch({
      datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      usingReRank: false
    });
    expect(fullTextResult.rawError).toBeUndefined();
    expect(loadWorkflowAutoRerankModelResourceMock).not.toHaveBeenCalled();
    expect(defaultSearchDatasetDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetIds: ['dataset_1', 'dataset_2'],
        model: embedA,
        datasetModels: undefined,
        searchMode: DatasetSearchModeEnum.fullTextRecall
      })
    );
    expect(fullTextResult[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      embeddingModel: embedA.name,
      searchMode: DatasetSearchModeEnum.fullTextRecall
    });

    // 3. 跨模型 + 纯图片查询不触发自动文本重排
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId },
      { _id: 'dataset_2', vectorModelId: embedB.modelId }
    ]);
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [],
      embeddingTokens: 10,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });
    await runSearch({
      datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
      userChatInput: '',
      datasetSearchInput: ['https://example.com/photo.png'],
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false
    });
    expect(loadWorkflowAutoRerankModelResourceMock).not.toHaveBeenCalled();

    // 4. 中途取消时按已完成分组的实际消耗结算一次，不写 datasetSearch track
    const stopController = new AbortController();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'dataset_1', vectorModelId: embedA.modelId },
      { _id: 'dataset_2', vectorModelId: embedB.modelId }
    ]);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(
      modelHandle.getDefaultModelData('rerank', { optional: true })
    );
    defaultSearchDatasetDataMock.mockImplementationOnce(async () => {
      stopController.abort('user stop');
      return {
        searchRes: [],
        embeddingTokens: 12,
        embeddingUsages: [{ model: embedA, inputTokens: 12 }],
        reRankInputTokens: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      };
    });
    usagePushMock.mockClear();
    vi.mocked(pushTrack.datasetSearch).mockClear();
    const stoppedRes = await runWithContext(
      {
        checkIsStopping: () => stopController.signal.aborted,
        stopSignal: stopController.signal,
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {}
      },
      () =>
        runSearch({
          datasets: [{ datasetId: 'dataset_1' }, { datasetId: 'dataset_2' }],
          searchMode: DatasetSearchModeEnum.embedding,
          usingReRank: false
        })
    );
    expect(stoppedRes).toEqual({});
    expect(usagePushMock).toHaveBeenCalledTimes(1);
    expect(usagePushMock).toHaveBeenCalledWith([
      expect.objectContaining({ modelId: 'embed-a', inputTokens: 12 })
    ]);
    expect(pushTrack.datasetSearch).not.toHaveBeenCalled();
  });

  it('settles completed embedding usage once when external recall fails', async () => {
    const { embedA, defaultRerank: rerankModel, modelHandle } = createMultiEmbeddingTestCatalog();
    formatModelChars2PointsMock.mockImplementation(({ inputTokens }: { inputTokens: number }) => ({
      totalPoints: inputTokens,
      modelName: 'model'
    }));

    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'native_1', type: DatasetTypeEnum.dataset, vectorModelId: embedA.modelId },
      { _id: 'ext_1', type: DatasetTypeEnum.externalDataset }
    ]);
    loadWorkflowAutoRerankModelResourceMock.mockResolvedValueOnce(rerankModel);
    defaultSearchDatasetDataMock.mockImplementationOnce(async (props) => {
      props.onStageUsage?.({
        embeddingUsages: [{ model: embedA, inputTokens: 88 }]
      });
      throw new Error('external plugin failed');
    });

    usagePushMock.mockClear();
    const errRes = await runSearch({
      datasets: [{ datasetId: 'native_1' }, { datasetId: 'ext_1' }],
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false
    });
    expect(errRes[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toBe(
      'external plugin failed'
    );
    expect(usagePushMock).toHaveBeenCalledTimes(1);
    expect(usagePushMock).toHaveBeenCalledWith([
      expect.objectContaining({ modelId: 'embed-a', inputTokens: 88 })
    ]);
  });

  it('keeps the workflow filter local and the target fingerprint internal', async () => {
    const { modelHandle } = createMultiEmbeddingTestCatalog();
    getTeamModelHandleOverrideMock.mockResolvedValueOnce(modelHandle);
    loadWorkflowDatasetResourcesMock.mockResolvedValueOnce([
      { _id: 'ext_1', type: DatasetTypeEnum.externalDataset }
    ]);
    const internalQuote = {
      id: 'ext-chunk-1',
      datasetId: 'ext_1',
      collectionId: 'external:ext_1:doc-1',
      sourceName: 'Remote.md',
      q: 'External snippet',
      a: '',
      chunkIndex: 0,
      score: [],
      updateTime: new Date(),
      externalTargetFingerprint: 'v1:must-never-leak-to-tool-output',
      externalSource: {}
    };
    defaultSearchDatasetDataMock.mockResolvedValueOnce({
      searchRes: [internalQuote],
      embeddingTokens: 0,
      reRankInputTokens: 0,
      usingSimilarityFilter: false,
      usingReRank: false
    });

    const explicitFilter = JSON.stringify({ tags: { $and: ['ops'] } });
    const searchOut = await runSearch({
      datasets: [{ datasetId: 'ext_1' }],
      collectionFilterMatch: explicitFilter,
      searchMode: DatasetSearchModeEnum.embedding,
      usingReRank: false
    });

    const lastSearchCall = defaultSearchDatasetDataMock.mock.calls.at(-1)?.[0];
    expect(lastSearchCall?.collectionFilterMatch).toBe(explicitFilter);
    expect(lastSearchCall).not.toHaveProperty('externalFilter');
    // 工作流输出变量（供 workflowTool / pluginOutput 消费）与 toolResponse 绝不可含内部指纹
    expect(searchOut.data?.quoteQA).toHaveLength(1);
    expect(searchOut.data?.quoteQA?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(JSON.stringify(searchOut[DispatchNodeResponseKeyEnum.toolResponse])).not.toContain(
      'externalTargetFingerprint'
    );
    // nodeResponse.quoteList 保留供 DB quoteAuth 持久化（出站层统一裁剪）
    expect(searchOut[DispatchNodeResponseKeyEnum.nodeResponse]?.quoteList?.[0]).toMatchObject({
      id: 'ext-chunk-1',
      externalTargetFingerprint: 'v1:must-never-leak-to-tool-output'
    });
  });
});

describe('isDatasetResourceMissingError', () => {
  it('identifies WorkflowResourceError as missing resource error', () => {
    expect(
      isDatasetResourceMissingError(
        new WorkflowResourceError('App resource is not declared: dataset:123')
      )
    ).toBe(true);
    expect(
      isDatasetResourceMissingError(
        new WorkflowResourceError('App resource is unavailable: dataset:123')
      )
    ).toBe(true);
  });

  it('identifies unExistDataset as missing resource error', () => {
    expect(isDatasetResourceMissingError(DatasetErrEnum.unExist)).toBe(true);
    expect(isDatasetResourceMissingError(new UserError(DatasetErrEnum.unExist))).toBe(true);
    expect(isDatasetResourceMissingError({ message: DatasetErrEnum.unExist })).toBe(true);
    expect(isDatasetResourceMissingError({ statusText: DatasetErrEnum.unExist })).toBe(true);
  });

  it('does not match unexpected system errors', () => {
    expect(isDatasetResourceMissingError(new Error('Database timeout'))).toBe(false);
    expect(isDatasetResourceMissingError(new Error('Cannot read properties of undefined'))).toBe(
      false
    );
    expect(isDatasetResourceMissingError(null)).toBe(false);
    expect(isDatasetResourceMissingError(undefined)).toBe(false);
    expect(isDatasetResourceMissingError({})).toBe(false);
  });
});
