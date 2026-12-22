import { isProVersion } from '../../../../../../../common/system/constants';
import { STOPPED_TOOL_RESPONSE_TEXT } from '../../../../../../../common/system/abort';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { DatasetSearchModeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import { formatCollectionFilterMatchParam } from '@fastgpt/global/core/dataset/search/tagFilter';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../../../../../common/logger';
import { pushTrack } from '../../../../../../../common/middle/tracks/utils';
import { countPromptTokens } from '../../../../../../../common/string/tiktoken/index';
import { resolveReadableCollectionIds } from '../../../../../../../support/permission/collection/auth';
import { formatModelChars2Points } from '../../../../../../../support/wallet/usage/utils';
import { calculateCompressionThresholds } from '../../../../../../ai/llm/compress/constants';
import { createLLMResponse } from '../../../../../../ai/llm/request';
import { parseJsonArgs } from '../../../../../../ai/utils';
import { defaultSearchDatasetData } from '../../../../../../dataset/search';
import type {
  DefaultSearchDatasetDataProps,
  SearchDatasetDataResponse
} from '../../../../../../dataset/search/type';
import { searchExternalDatasetCore } from '../../../../../../dataset/search/externalDataset';
import { getTeamModelHandle } from '../../../../../../ai/model/catalog/service';
import { loadWorkflowModelResource } from '../../../../../resource/service';
import { filterDatasetsByTmbId } from '../../../../../../dataset/utils';
import { loadWorkflowDatasetResources } from '../../../../../resource/service';
import { resolveWorkflowDatasetSearchModels } from '../../../../dataset/models';
import {
  createChunkSelectionChildNodeResponse,
  createImageCaptionChildNodeResponse,
  createQueryExtensionChildNodeResponse
} from '../../../../dataset/nodeResponse';
import { normalizeDatasetSearchInput } from '../../../../dataset/utils';
import { formatDatasetSearchToolResponse } from '../../../../dataset/toolResponse';
import { createNodeSummary, getNodeSummaryData } from '../../../../utils/summary';
import type { DispatchSubAppResponse } from '../../type';
import { DatasetSearchToolSchema } from './utils';
const logger = getLogger(LogCategories.MODULE.AI.AGENT);

type DatasetSearchParams = {
  appTeamId?: string;
  teamId: string;
  tmbId: string;
  isAnonymousVisitor?: boolean;
  args: string;
  llmModel: LLMModelDataType;
  userKey?: OpenaiAccountType;
  datasetParams?: AppFormEditFormType['dataset'];
  /**
   * 用户原始问题（未经 LLM 改写）。Agent 生成的检索词往往已把别名换成标准词
   * （例：问题「枕瓜排骨汤」→ 检索词「冬瓜排骨汤的做法」），同义词映射装饰需要
   * 原始问题才能把「问题原词 → 标准词」对齐到命中分块。
   */
  userQuery?: string;
  stopSignal?: AbortSignal;
};

/**
 * 格式化知识库搜索结果为 Agent 工具响应。
 *
 * 与简易应用的 dataset search 节点保持同一协议：提示词负责约束模型生成 `[id](CITE)`，
 * cites 只提供本次检索实际返回的引用内容，避免模型引用不存在的知识块。
 */
const formatDatasetSearchResponse = (searchResults: SearchDataResponseItemType[]): string => {
  if (searchResults.length === 0) {
    return '未找到相关信息。';
  }

  return JSON.stringify(formatDatasetSearchToolResponse(searchResults), null, 2);
};

/**
 * 调用 LLM 自动选择最相关的分块
 * @returns 选中的分块 ID 列表和 usage
 */
const selectRelevantChunksByLLM = async ({
  query,
  chunks,
  model,
  userKey,
  teamId,
  stopSignal
}: {
  query: string;
  chunks: SearchDataResponseItemType[];
  model: LLMModelDataType;
  userKey?: OpenaiAccountType;
  teamId: string;
  stopSignal?: AbortSignal;
}): Promise<
  | {
      ids: string[];
      usage: ChatNodeUsageType;
      requestId: string;
      seconds: number;
    }
  | undefined
> => {
  const threshold = calculateCompressionThresholds(model.config.maxContext).datasetSearchSelection;
  const searchResponseText = chunks.map((item) => `${item.q}\n${item.a || ''}`).join('\n');
  const estimatedTokens = await countPromptTokens(searchResponseText, { source: 'dataset_recall' });

  // 超过一定阈值才进行裁切
  if (estimatedTokens <= threshold || stopSignal?.aborted) {
    return;
  }

  const chunkSummaries = chunks
    .map((chunk, index) => {
      const source = chunk.sourceName || `来源${index + 1}`;
      const score = chunk.score?.[0]?.value.toFixed(3) || '0';
      const summary = chunk.q.substring(0, 150) + (chunk.q.length > 150 ? '...' : '');

      return `${index + 1}. [ID:${chunk.id}] ${source}\n   相似度: ${score}\n   内容: ${summary}`;
    })
    .join('\n\n');

  const prompt = `用户查询：${query}

以下是从知识库中搜索到的 ${chunks.length} 个相关分块：
${chunkSummaries}

请根据用户查询的相关性，选择最相关的 ${Math.floor(chunks.length / 2)} 个分块。

【重要】输出格式要求：
1. 只返回分块 ID，用方括号包裹，用逗号分隔
2. 格式必须严格为：[id1,id2,id3]
3. 不要添加任何其他文字、标点或解释
4. 不要添加换行符
5. 确保返回的 ID 都在上述列表中存在

示例：[chunk_id_1,chunk_id_2,chunk_id_3]`;

  try {
    const llmStartTime = Date.now();
    const response = await createLLMResponse({
      userKey,
      teamId,
      signal: stopSignal,
      body: {
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: false
      }
    });
    if (stopSignal?.aborted) {
      return;
    }

    const content = response.answerText || '';
    const ids = content
      .replace(/[\[\]]/g, '')
      .split(/[,，\n]/)
      .map((id: string) => id.trim())
      .filter((id: string) => id && chunks.some((c) => c.id === id));

    // 计算 usage
    const { totalPoints } = formatModelChars2Points({
      model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cacheReadTokens: response.usage.cacheReadTokens,
      cacheCreationTokens: response.usage.cacheCreationTokens
    });

    const usage: ChatNodeUsageType = {
      totalPoints: response.usage.usedUserOpenAIKey ? 0 : totalPoints,
      moduleName: i18nT('account_usage:dataset_chunk_selection'),
      modelId: model.modelId,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cacheReadTokens: response.usage.cacheReadTokens,
      cacheCreationTokens: response.usage.cacheCreationTokens
    };
    const seconds = +((Date.now() - llmStartTime) / 1000).toFixed(2);

    return { ids, usage, requestId: response.requestId, seconds };
  } catch (error) {
    if (!stopSignal?.aborted) {
      getLogger(LogCategories.MODULE.AI.AGENT).error('[Agent Dataset Search] AI selection failed', {
        error
      });
    }
    return;
  }
};

export const dispatchAgentDatasetSearch = async ({
  args,
  datasetParams,
  appTeamId,
  teamId,
  tmbId,
  isAnonymousVisitor,
  llmModel,
  userKey,
  userQuery,
  stopSignal
}: DatasetSearchParams): Promise<DispatchSubAppResponse> => {
  if (stopSignal?.aborted) {
    return {
      response: STOPPED_TOOL_RESPONSE_TEXT
    };
  }
  if (!datasetParams || datasetParams.datasets.length === 0) {
    return {
      response: 'No dataset selected'
    };
  }

  const toolParams = DatasetSearchToolSchema.safeParse(parseJsonArgs(args));
  if (!toolParams.success) {
    return {
      response: toolParams.error.message
    };
  }

  const queries = toolParams.data.query;
  const { textQueries, imageQueries } = await normalizeDatasetSearchInput(queries);
  if (textQueries.length === 0 && imageQueries.length === 0) {
    return {
      response: 'Query is empty'
    };
  }
  const query = textQueries.join('\n');

  logger.debug('[Agent Dataset Search] Starting', {
    queries,
    datasetParams
  });

  const nodeSummary = createNodeSummary();
  let pendingExternalExtension:
    | {
        model: LLMModelDataType;
        result: NonNullable<SearchDatasetDataResponse['queryExtensionResult']>;
      }
    | undefined;
  try {
    const requestedDatasetIds = toUniqueNormalizedIds(
      datasetParams.datasets.map((item) => item.datasetId)
    );
    const datasetIds = datasetParams.authTmbId
      ? await filterDatasetsByTmbId({
          datasetIds: requestedDatasetIds,
          tmbId
        })
      : requestedDatasetIds;

    if (datasetIds.length === 0) {
      return {
        response: 'No authorized dataset selected'
      };
    }

    // Collection 级权限可读集合仅对真实成员鉴权生效；authTmbId 未设置时不做 collection 级过滤。
    // 不传 ignoreTeamOwner：DISABLE_APIDATASET_SUPER_ADMIN 只作用于知识库管理侧，检索仍按团队 owner 短路。
    const readableCollectionIdList = datasetParams.authTmbId
      ? await resolveReadableCollectionIds({
          teamId,
          datasetIds,
          tmbId
        })
      : undefined;

    const effectiveAppTeamId = appTeamId || teamId;
    const userInfo = {
      teamId,
      tmbId,
      ...(isAnonymousVisitor ? { isAnonymousVisitor: true } : {})
    };

    // 全量加载并鉴权所有目标知识库；检索模型按搜索模式解析（纯全文仅解析首库模型，语义/混合严格校验全部库）。
    const resolvedDatasets = await loadWorkflowDatasetResources({
      datasetIds,
      tmbId
    });
    if (resolvedDatasets.length === 0) {
      return {
        response: 'No authorized dataset selected'
      };
    }
    const resolvedDatasetIds = resolvedDatasets.map((dataset) => String(dataset._id));
    const singleExternalDataset =
      resolvedDatasets.length === 1 && resolvedDatasets[0]?.type === DatasetTypeEnum.externalDataset
        ? resolvedDatasets[0]
        : undefined;
    const isExternalDataset = Boolean(singleExternalDataset);
    const externalModelHandle = isExternalDataset
      ? await getTeamModelHandle({ teamId: effectiveAppTeamId })
      : undefined;
    const nativeModels = isExternalDataset
      ? undefined
      : await resolveWorkflowDatasetSearchModels({
          appTeamId: effectiveAppTeamId,
          userInfo,
          datasets: resolvedDatasets,
          searchMode: datasetParams.searchMode,
          hasTextQueries: textQueries.length > 0,
          usingReRank: datasetParams.usingReRank,
          rerankModelId: datasetParams.rerankModelId,
          rerankWeight: datasetParams.rerankWeight ?? 0.5,
          rerankCandidateNum: datasetParams.rerankCandidateNum,
          usingExtensionQuery: datasetParams.datasetSearchUsingExtensionQuery,
          extensionModelId: datasetParams.datasetSearchExtensionModelId
        });
    const vectorModel = nativeModels?.vectorModel;
    const datasetModels = nativeModels?.datasetModels;
    const uniqueVectorModels = nativeModels?.uniqueVectorModels ?? [];
    const vlmModelData = nativeModels?.vlmModel;
    const rerankModelData = nativeModels?.rerankModel;
    const isAutoReRank = nativeModels?.isAutoReRank ?? false;
    const effectiveUsingReRank = nativeModels?.effectiveUsingReRank ?? false;
    const effectiveRerankWeight =
      nativeModels?.effectiveRerankWeight ?? datasetParams.rerankWeight ?? 0.5;
    const effectiveRerankCandidateNum =
      nativeModels?.effectiveRerankCandidateNum ?? datasetParams.rerankCandidateNum;
    const extensionModelData = isExternalDataset
      ? datasetParams.datasetSearchUsingExtensionQuery
        ? await loadWorkflowModelResource({
            appTeamId: effectiveAppTeamId,
            userInfo,
            modelId: datasetParams.datasetSearchExtensionModelId,
            fallbackToDefault: true,
            modelHandle: externalModelHandle
          })
        : undefined
      : nativeModels?.extensionModel;

    const searchData: DefaultSearchDatasetDataProps = {
      histories: [],
      teamId,
      textQueries,
      imageQueries,
      // 原始问题只参与同义词映射装饰（不参与召回/重排），理由见 userQuery 注释。
      rawQueries: userQuery ? [userQuery] : undefined,
      model: vectorModel!,
      datasetModels,
      vlmModel: vlmModelData,
      similarity: datasetParams.similarity ?? 0.4,
      limit: datasetParams.limit || 5000,
      datasetIds: resolvedDatasetIds,
      searchMode: datasetParams.searchMode,
      embeddingWeight: datasetParams.embeddingWeight,
      usingReRank: effectiveUsingReRank,
      isAutoReRank,
      rerankModel: rerankModelData,
      rerankWeight: effectiveRerankWeight,
      rerankCandidateNum: effectiveRerankCandidateNum,
      datasetSearchUsingExtensionQuery: datasetParams.datasetSearchUsingExtensionQuery ?? false,
      datasetSearchExtensionModel: extensionModelData,
      datasetSearchExtensionBg: datasetParams.datasetSearchExtensionBg,
      collectionFilterMatch: formatCollectionFilterMatchParam({
        value: datasetParams.collectionFilterMatch
      }),
      readableCollectionIdList,
      metadataFilterEnabled: isProVersion(),
      userKey,
      stopSignal
    };
    // retrievalResults：重排前的候选快照，由检索层在 usingReRank 成立且
    // RETRIEVAL_RESULTS_LIMIT > 0 时产出；此处只透出，不参与后续选块与提示词拼装。
    const {
      searchRes,
      embeddingTokens,
      embeddingUsages,
      reRankInputTokens,
      usingSimilarityFilter,
      usingReRank: searchUsingReRank,
      queryExtensionResult,
      imageCaptionResult,
      retrievalResults
    } = singleExternalDataset
      ? await searchExternalDatasetCore({
          dataset: singleExternalDataset,
          teamId,
          tmbId,
          textQueries,
          imageQueries,
          // 第三方知识库由上游平台自身管理检索阈值与过滤策略，避免透传原生默认 similarity=0.4 或历史 filter
          similarity: undefined,
          limit: datasetParams.limit || 5000,
          collectionFilterMatch: undefined,
          strictImageGate: false,
          histories: [],
          userKey,
          datasetSearchUsingExtensionQuery: datasetParams.datasetSearchUsingExtensionQuery ?? false,
          datasetSearchExtensionModel: extensionModelData,
          datasetSearchExtensionBg: datasetParams.datasetSearchExtensionBg,
          onQueryExtensionComplete: (extResult) => {
            if (extensionModelData) {
              pendingExternalExtension = { model: extensionModelData, result: extResult };
            }
          },
          stopSignal
        })
      : await defaultSearchDatasetData({
          histories: [],
          teamId,
          textQueries,
          imageQueries,
          // 原始问题只参与同义词映射装饰（不参与召回/重排），理由见 userQuery 注释。
          rawQueries: userQuery ? [userQuery] : undefined,
          model: vectorModel!,
          vlmModel: vlmModelData,
          similarity: datasetParams.similarity ?? 0.4,
          limit: datasetParams.limit || 5000,
          datasetIds,
          searchMode: datasetParams.searchMode,
          embeddingWeight: datasetParams.embeddingWeight,
          usingReRank: datasetParams.usingReRank,
          rerankModel: rerankModelData,
          rerankWeight: datasetParams.rerankWeight ?? 0.5,
          rerankCandidateNum: datasetParams.rerankCandidateNum,
          datasetSearchUsingExtensionQuery: datasetParams.datasetSearchUsingExtensionQuery ?? false,
          datasetSearchExtensionModel: extensionModelData,
          datasetSearchExtensionBg: datasetParams.datasetSearchExtensionBg,
          collectionFilterMatch,
          readableCollectionIdList,
          metadataFilterEnabled: isProVersion(),
          userKey,
          stopSignal
        });
    if (!stopSignal?.aborted) {
      pushTrack.datasetSearch({ datasetIds: resolvedDatasetIds, teamId });
    }

    // count bill results
    const usages: ChatNodeUsageType[] = [];
    const childrenResponses: ChatHistoryItemResType[] = [];
    let childrenResponsePoints = 0;
    let searchResults = searchRes;

    // 合并其他的 usages
    {
      // 1. Query extension
      if (queryExtensionResult) {
        const { totalPoints } = formatModelChars2Points({
          model: extensionModelData!,
          inputTokens: queryExtensionResult.inputTokens,
          outputTokens: queryExtensionResult.outputTokens,
          cacheReadTokens: queryExtensionResult.cacheReadTokens,
          cacheCreationTokens: queryExtensionResult.cacheCreationTokens
        });
        const queryExtensionUsage: ChatNodeUsageType = {
          totalPoints: queryExtensionResult.usedUserOpenAIKey ? 0 : totalPoints,
          moduleName: i18nT('common:core.module.template.Query extension'),
          modelId: extensionModelData!.modelId,
          inputTokens: queryExtensionResult.inputTokens,
          outputTokens: queryExtensionResult.outputTokens,
          cacheReadTokens: queryExtensionResult.cacheReadTokens,
          cacheCreationTokens: queryExtensionResult.cacheCreationTokens
        };
        usages.push(queryExtensionUsage);
        childrenResponsePoints += queryExtensionUsage.totalPoints;
        childrenResponses.push(
          createQueryExtensionChildNodeResponse({
            requestIds: [queryExtensionResult.requestId],
            usage: queryExtensionUsage,
            modelName: extensionModelData!.name,
            seconds: queryExtensionResult.seconds,
            query: queryExtensionResult.query,
            embeddingTokens: queryExtensionResult.embeddingTokens
          })
        );

        if (vectorModel && queryExtensionResult.embeddingTokens > 0) {
          const { totalPoints: embeddingPoints } = formatModelChars2Points({
            model: vectorModel,
            inputTokens: queryExtensionResult.embeddingTokens
          });
          usages.push({
            totalPoints: embeddingPoints,
            moduleName: `${i18nT('account_usage:ai.query_extension_embedding')}`,
            modelId: vectorModel.modelId,
            inputTokens: queryExtensionResult.embeddingTokens,
            outputTokens: 0
          });
        }
      }

      if (imageCaptionResult) {
        const { totalPoints } = formatModelChars2Points({
          model: vlmModelData!,
          inputTokens: imageCaptionResult.inputTokens,
          outputTokens: imageCaptionResult.outputTokens,
          cacheReadTokens: imageCaptionResult.cacheReadTokens,
          cacheCreationTokens: imageCaptionResult.cacheCreationTokens
        });
        const imageCaptionUsage: ChatNodeUsageType = {
          totalPoints: imageCaptionResult.usedUserOpenAIKey ? 0 : totalPoints,
          moduleName: i18nT('account_usage:image_parse'),
          modelId: vlmModelData!.modelId,
          inputTokens: imageCaptionResult.inputTokens,
          outputTokens: imageCaptionResult.outputTokens,
          cacheReadTokens: imageCaptionResult.cacheReadTokens,
          cacheCreationTokens: imageCaptionResult.cacheCreationTokens
        };
        usages.push(imageCaptionUsage);
        childrenResponsePoints += imageCaptionUsage.totalPoints;
        childrenResponses.push(
          createImageCaptionChildNodeResponse({
            requestIds: imageCaptionResult.requestIds,
            usage: imageCaptionUsage,
            modelName: vlmModelData!.name,
            seconds: imageCaptionResult.seconds,
            queries: imageCaptionResult.queries
          })
        );
      }
    }

    {
      // 2. Search vector（多 Embedding 模型按模型精确分账）
      const resolvedEmbeddingUsages =
        embeddingUsages && embeddingUsages.length > 0
          ? embeddingUsages
          : vectorModel
            ? [{ model: vectorModel, inputTokens: embeddingTokens }]
            : [];
      for (const usage of resolvedEmbeddingUsages) {
        const { totalPoints: embeddingTotalPoints } = formatModelChars2Points({
          model: usage.model,
          inputTokens: usage.inputTokens
        });
        usages.push({
          totalPoints: embeddingTotalPoints,
          moduleName: i18nT('account_usage:dataset_search'),
          modelId: usage.model.modelId,
          inputTokens: usage.inputTokens
        });
      }
      // 3. Rerank
      if (searchUsingReRank && rerankModelData) {
        const { totalPoints: reRankTotalPoints } = formatModelChars2Points({
          model: rerankModelData,
          inputTokens: reRankInputTokens
        });
        usages.push({
          totalPoints: reRankTotalPoints,
          moduleName: i18nT('account_usage:rerank'),
          modelId: rerankModelData.modelId,
          inputTokens: reRankInputTokens
        });
      }
    }

    const buildStoppedDatasetResult = () => {
      const billableUsages = usages.filter(
        (item) =>
          (item.inputTokens ?? 0) > 0 || (item.outputTokens ?? 0) > 0 || item.totalPoints > 0
      );
      return {
        response: STOPPED_TOOL_RESPONSE_TEXT,
        ...(billableUsages.length > 0 ? { usages: billableUsages } : {})
      };
    };

    if (stopSignal?.aborted) {
      return buildStoppedDatasetResult();
    }

    // LLM Pick Chunks (compress search results if too long)
    const selectionQuery = [query, ...(imageCaptionResult?.queries ?? [])]
      .filter(Boolean)
      .join('\n');
    const pickResults = await selectRelevantChunksByLLM({
      query: selectionQuery,
      chunks: searchRes,
      model: llmModel,
      userKey,
      teamId,
      stopSignal
    });
    if (stopSignal?.aborted) {
      return buildStoppedDatasetResult();
    }
    if (pickResults) {
      if (pickResults.ids.length > 0) {
        searchResults = searchResults.filter((item) => pickResults.ids.includes(item.id));
      }
      // 将 AI 分块选择记录为知识库搜索子调用，requestId 跟随 child nodeResponse 展示。
      if (pickResults.usage) {
        usages.push(pickResults.usage);
        childrenResponsePoints += pickResults.usage.totalPoints;
        childrenResponses.push(
          createChunkSelectionChildNodeResponse({
            requestIds: [pickResults.requestId],
            usage: pickResults.usage,
            modelName: llmModel.name,
            seconds: pickResults.seconds,
            selectedChunkIds: pickResults.ids
          })
        );
      }
    }
    const formattedResponse = formatDatasetSearchResponse(searchResults);

    const nodeResponse: DispatchSubAppResponse['nodeResponse'] = {
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      moduleName: i18nT('chat:dataset_search'),
      totalPoints:
        usages.reduce((sum, usage) => sum + usage.totalPoints, 0) - childrenResponsePoints,
      datasetQueries: [...textQueries, ...imageQueries],
      embeddingModel:
        uniqueVectorModels.length > 0
          ? uniqueVectorModels.map((item) => item.name).join(', ')
          : undefined,
      embeddingTokens,
      similarity: usingSimilarityFilter ? (datasetParams.similarity ?? 0.4) : undefined,
      limit: datasetParams.limit || 5000,
      searchMode: datasetParams.searchMode,
      embeddingWeight:
        datasetParams.searchMode === DatasetSearchModeEnum.mixedRecall
          ? datasetParams.embeddingWeight
          : undefined,
      // Rerank
      ...(searchUsingReRank && {
        rerankModel: rerankModelData?.name,
        rerankWeight: effectiveRerankWeight,
        reRankInputTokens
      }),
      searchUsingReRank,
      ...(childrenResponses.length > 0 ? { childrenResponses } : {}),
      // Results
      quoteList: searchResults,
      // 融合候选集快照：检索层仅在重排开启且 RETRIEVAL_RESULTS_LIMIT > 0 时产出。
      // Agent 原样透出，与原生检索节点保持同一份「召回 vs 重排」对比语义。
      ...(retrievalResults?.length ? { retrievalResults } : {})
    };

    return {
      response: formattedResponse,
      usages: usages,
      nodeSummary: getNodeSummaryData(nodeSummary),
      nodeResponse
    };
  } catch (error) {
    // 外部知识库查询扩展已产生模型消耗时，即使远端检索异常或取消也要把用量交回 Agent 结算一次。
    const settledExtensionUsages: ChatNodeUsageType[] = [];
    if (pendingExternalExtension) {
      const { model, result: extResult } = pendingExternalExtension;
      if (extResult.inputTokens > 0 || extResult.outputTokens > 0) {
        const { totalPoints } = formatModelChars2Points({
          model,
          inputTokens: extResult.inputTokens,
          outputTokens: extResult.outputTokens,
          cacheReadTokens: extResult.cacheReadTokens,
          cacheCreationTokens: extResult.cacheCreationTokens
        });
        settledExtensionUsages.push({
          totalPoints: extResult.usedUserOpenAIKey ? 0 : totalPoints,
          moduleName: i18nT('common:core.module.template.Query extension'),
          modelId: model.modelId,
          inputTokens: extResult.inputTokens,
          outputTokens: extResult.outputTokens,
          cacheReadTokens: extResult.cacheReadTokens,
          cacheCreationTokens: extResult.cacheCreationTokens
        });
      }
    }
    if (stopSignal?.aborted) {
      return {
        response: STOPPED_TOOL_RESPONSE_TEXT,
        ...(settledExtensionUsages.length > 0 ? { usages: settledExtensionUsages } : {})
      };
    }
    logger.error('[Agent Dataset Search] Failed', { error });
    const response = `Failed to search dataset: ${getErrText(error)}`;
    return {
      response,
      ...(settledExtensionUsages.length > 0 ? { usages: settledExtensionUsages } : {}),
      nodeSummary: getNodeSummaryData(nodeSummary),
      errorMessage: response
    };
  }
};
