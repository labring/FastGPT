import { isProVersion } from '../../../../common/system/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { getChatItemTextContent } from '@fastgpt/global/core/chat/utils';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { stripExternalTargetFingerprint } from '../../../../common/response/externalQuote';
import { isActiveAutoDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { NodeOutputKeyEnum, NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { SelectedDatasetType } from '@fastgpt/global/core/workflow/type/io';
import { type ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { pushTrack } from '../../../../common/middle/tracks/utils';
import { resolveReadableCollectionIds } from '../../../../support/permission/collection/auth';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { getTeamModelHandle } from '../../../ai/model/catalog/service';
import {
  extractMetadataFilter,
  type MetadataFilterExtractResult
} from '../../../ai/functions/metadataFilter';
import { defaultSearchDatasetData } from '../../../dataset/search';
import {
  filterExternalSearchDatasets,
  filterNativeSearchDatasets
} from '../../../dataset/search/externalDataset';
import { createDatasetSearchUsageCollector } from '../../../dataset/search/usage';
import { filterDatasetsByTmbId } from '../../../dataset/utils';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  isWorkflowResourceError,
  loadWorkflowDatasetResources,
  loadWorkflowModelResource
} from '../../resource/service';
import { getNodeErrResponse } from '../utils';
import { resolveWorkflowDatasetSearchModels } from './models';
import {
  createImageCaptionChildNodeResponse,
  createQueryExtensionChildNodeResponse
} from './nodeResponse';
import { normalizeDatasetSearchInput } from './utils';
import { formatDatasetSearchToolResponse } from './toolResponse';
import { isWorkflowStopping, WorkflowContext } from '../context';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DATASET);

type DatasetSearchProps = ModuleDispatchProps<{
  [NodeInputKeyEnum.datasetSelectList]: SelectedDatasetType[];
  [NodeInputKeyEnum.datasetSimilarity]: number;
  [NodeInputKeyEnum.datasetMaxTokens]: number;
  [NodeInputKeyEnum.userChatInput]?: string;
  [NodeInputKeyEnum.datasetSearchInput]?: string[];
  [NodeInputKeyEnum.datasetSearchMode]: DatasetSearchModeEnum;
  [NodeInputKeyEnum.datasetSearchEmbeddingWeight]?: number;

  [NodeInputKeyEnum.datasetSearchUsingReRank]: boolean;
  [NodeInputKeyEnum.datasetSearchRerankModelId]?: string;
  [NodeInputKeyEnum.datasetSearchRerankWeight]?: number;
  [NodeInputKeyEnum.datasetSearchRerankCandidateNum]?: number;

  [NodeInputKeyEnum.collectionFilterMatch]: unknown;
  [NodeInputKeyEnum.collectionFilterModelId]?: string;
  [NodeInputKeyEnum.authTmbId]?: boolean;

  [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]: boolean;
  [NodeInputKeyEnum.datasetSearchExtensionModelId]?: string;
  [NodeInputKeyEnum.datasetSearchExtensionBg]: string;
}>;
export type DatasetSearchResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.datasetQuoteQA]: SearchDataResponseItemType[];
}>;

/**
 * 识别知识库缺失及兼容的工作流资源错误，只对已知资源问题降级日志。
 * 加载器须原样抛出数据库等系统异常，避免将查询失败误判为资源不存在。
 */
export const isDatasetResourceMissingError = (error: unknown): boolean => {
  if (isWorkflowResourceError(error)) return true;
  if (error === DatasetErrEnum.unExist) return true;

  const errObj = error as { message?: string; statusText?: string } | null;
  if (typeof errObj === 'object' && errObj !== null) {
    if (errObj.message === DatasetErrEnum.unExist || errObj.statusText === DatasetErrEnum.unExist) {
      return true;
    }
  }

  return false;
};

/** 知识库检索工作流节点执行入口 */
export const dispatchDatasetSearch = async (
  props: DatasetSearchProps
): Promise<DatasetSearchResponse> => {
  const {
    runningAppInfo: { teamId },
    runningUserInfo,
    externalProvider,
    histories,
    query: originQuery,
    node,
    params: {
      datasets = [],
      similarity,
      limit = 5000,
      userChatInput = '',
      datasetSearchInput = [],
      authTmbId = false,
      collectionFilterMatch,
      collectionFilterModelId,
      searchMode,
      embeddingWeight,
      usingReRank,
      rerankModelId,
      rerankWeight,
      rerankCandidateNum,

      datasetSearchUsingExtensionQuery,
      datasetSearchExtensionModelId,
      datasetSearchExtensionBg
    }
  } = props as DatasetSearchProps;
  const { tmbId, isAnonymousVisitor } = runningUserInfo;
  const userInfo = {
    teamId: runningUserInfo.teamId || teamId,
    tmbId,
    ...(isAnonymousVisitor ? { isAnonymousVisitor: true } : {})
  };

  if (!Array.isArray(datasets)) {
    return Promise.reject(i18nT('chat:dataset_quote_type error'));
  }

  if (datasets.length === 0) {
    return getNodeErrResponse({ error: i18nT('common:core.chat.error.Select dataset empty') });
  }

  const emptyResult: DatasetSearchResponse = {
    data: {
      quoteQA: []
    },
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      totalPoints: 0,
      query: '',
      limit,
      searchMode
    },
    [DispatchNodeResponseKeyEnum.toolResponse]: []
  };

  const searchQueries = userChatInput ? [userChatInput] : datasetSearchInput;

  const { textQueries, imageQueries } = await normalizeDatasetSearchInput(searchQueries);
  if (textQueries.length === 0 && imageQueries.length === 0) {
    return emptyResult;
  }

  let settledSearchUsage = false;
  let searchUsageCollector: ReturnType<typeof createDatasetSearchUsageCollector> | undefined;

  try {
    const requestedDatasetIds = toUniqueNormalizedIds(datasets.map((item) => item.datasetId));
    const datasetIds = authTmbId
      ? await filterDatasetsByTmbId({
          datasetIds: requestedDatasetIds,
          tmbId
        })
      : requestedDatasetIds;

    if (datasetIds.length === 0) {
      return emptyResult;
    }

    // Collection 级权限可读集合仅对真实成员鉴权生效；authTmbId=false（应用内预选 dataset，
    // 无当前用户身份）时不做 collection 级过滤，按 dataset 全量召回。
    // 不传 ignoreTeamOwner：DISABLE_APIDATASET_SUPER_ADMIN 只作用于知识库管理侧，检索仍按团队 owner 短路。
    const readableCollectionIdList = authTmbId
      ? await resolveReadableCollectionIds({
          teamId: userInfo.teamId,
          datasetIds,
          tmbId
        })
      : undefined;

    // 全量加载并鉴权所有目标知识库；检索模型按搜索模式解析（纯全文仅解析首库模型，语义/混合严格校验全部库）。
    const resolvedDatasets = await loadWorkflowDatasetResources({
      datasetIds,
      tmbId
    });
    if (resolvedDatasets.length === 0) {
      return emptyResult;
    }
    const resolvedDatasetIds = resolvedDatasets.map((dataset) => String(dataset._id));
    const usageDatasetId = resolvedDatasetIds.length === 1 ? resolvedDatasetIds[0] : undefined;
    const nativeDatasets = filterNativeSearchDatasets(resolvedDatasets);
    const externalDatasets = filterExternalSearchDatasets(resolvedDatasets);
    const nativeDatasetIds = nativeDatasets.map((dataset) => String(dataset._id));

    const resolvedModels = await resolveWorkflowDatasetSearchModels({
      appTeamId: teamId,
      userInfo,
      datasets: resolvedDatasets,
      searchMode,
      hasTextQueries: textQueries.length > 0,
      usingReRank,
      rerankModelId,
      rerankWeight,
      rerankCandidateNum,
      usingExtensionQuery: datasetSearchUsingExtensionQuery,
      extensionModelId: datasetSearchExtensionModelId
    });
    const vectorModel = resolvedModels.vectorModel;
    const datasetModels = resolvedModels.datasetModels;
    const uniqueVectorModels = resolvedModels.uniqueVectorModels;
    const vlmModel = resolvedModels.vlmModel;
    const rerankModelData = resolvedModels.rerankModel;
    const isAutoReRank = resolvedModels.isAutoReRank;
    const effectiveUsingReRank = resolvedModels.effectiveUsingReRank;
    const effectiveRerankWeight = resolvedModels.effectiveRerankWeight ?? rerankWeight;
    const effectiveRerankCandidateNum = resolvedModels.effectiveRerankCandidateNum;
    const extensionModelData = resolvedModels.extensionModel;
    searchUsageCollector = createDatasetSearchUsageCollector({
      datasetId: usageDatasetId,
      embeddingModel: vectorModel,
      rerankModel: rerankModelData,
      extensionModel: extensionModelData,
      vlmModel
    });

    let effectiveCollectionFilterMatch: string | undefined =
      typeof collectionFilterMatch === 'string' ? collectionFilterMatch : undefined;
    let autoFilterExtract:
      | { result: MetadataFilterExtractResult; model: LLMModelDataType }
      | undefined;
    let autoCollectionFilterMatch:
      | {
          logic: 'AND' | 'OR';
          mode: 'auto';
          conditions: MetadataFilterExtractResult['value']['conditions'];
          filterTime?: number;
        }
      | undefined;
    if (isProVersion() && isActiveAutoDatasetTagFilterValue(collectionFilterMatch)) {
      try {
        const modelHandle = await getTeamModelHandle({ teamId });
        const filterModel = await loadWorkflowModelResource({
          appTeamId: teamId,
          userInfo,
          modelId: collectionFilterModelId,
          modelHandle
        });
        const extracted = await extractMetadataFilter({
          query: textQueries.join('\n'),
          datasetIds: resolvedDatasetIds,
          model: filterModel,
          teamId,
          userKey: externalProvider.openaiAccount,
          signal: WorkflowContext.getStore()?.stopSignal
        });
        effectiveCollectionFilterMatch = extracted?.filter;
        if (extracted) {
          autoFilterExtract = { result: extracted, model: filterModel };
          autoCollectionFilterMatch = {
            ...extracted.value,
            mode: 'auto',
            filterTime: extracted.seconds
          };
        }
      } catch (error) {
        logger.warn('Automatic collection filter failed open', { error });
        effectiveCollectionFilterMatch = undefined;
      }
    }
    // start search（原生单/多 Embedding、单/多外部库及原生+外部混合库走统一多源召回管道）
    const {
      searchRes,
      embeddingTokens,
      reRankInputTokens,
      usingSimilarityFilter,
      usingReRank: searchUsingReRank,
      retrievalResults,
      queryExtensionResult,
      imageCaptionResult
    } = await defaultSearchDatasetData({
      histories,
      teamId,
      tmbId,
      textQueries,
      imageQueries,
      // 用户原始问题只参与同义词映射装饰（不参与召回/重排）：Agent 工具链路可能把检索词
      // 改写成标准词（例：问题「枕瓜排骨汤」→ 检索词「冬瓜排骨汤的做法」），别名不在
      // textQueries 里；装饰层需要原始问题才能把「问题原词 → 标准词」对齐到命中分块。
      rawQueries: [
        ...(userChatInput ? [userChatInput] : []),
        ...(() => {
          const text = getChatItemTextContent(originQuery);
          return text ? [text] : [];
        })()
      ],
      model: vectorModel,
      datasetModels,
      vlmModel,
      similarity,
      limit,
      datasetIds: nativeDatasetIds,
      externalDatasets,
      // 第三方知识库由上游平台自身管理检索阈值；本地 collectionFilterMatch 仅作用于本地原生库，外部库直接忽略
      externalSimilarity: undefined,
      strictExternalImageGate: false,
      searchMode,
      embeddingWeight,
      usingReRank: effectiveUsingReRank,
      isAutoReRank,
      rerankModel: rerankModelData,
      rerankWeight: effectiveRerankWeight,
      rerankCandidateNum: effectiveRerankCandidateNum,
      collectionFilterMatch: effectiveCollectionFilterMatch,
      metadataFilterEnabled: isProVersion(),
      readableCollectionIdList,
      stopSignal: WorkflowContext.getStore()?.stopSignal,
      datasetSearchUsingExtensionQuery,
      datasetSearchExtensionModel: extensionModelData,
      datasetSearchExtensionBg,
      userKey: externalProvider.openaiAccount,
      onStageUsage: searchUsageCollector.recordStageUsage
    });
    const isStoppingAfterSearch = isWorkflowStopping();
    if (!isStoppingAfterSearch) {
      pushTrack.datasetSearch({ datasetIds: resolvedDatasetIds, teamId });
    }
    // 统一从唯一阶段账源导出节点账单与子调用明细；正常/停止/异常三条出口严格共享同一份记录。
    const {
      usages: nodeUsages,
      queryExtensionUsage,
      imageCaptionUsage
    } = searchUsageCollector.toChatNodeBilling({
      embeddingModuleName: node.name
    });
    const childrenResponses: ChatHistoryItemResType[] = [];
    let childrenResponsePoints = 0;
      // 0. Automatic tag filter extraction (billable LLM call; no separate child row)
      if (autoFilterExtract) {
        const { result, model } = autoFilterExtract;
        const { totalPoints } = formatModelChars2Points({
          model,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          cacheReadTokens: result.cacheReadTokens,
          cacheCreationTokens: result.cacheCreationTokens
        });
        nodeUsages.push({
          totalPoints: result.usedUserOpenAIKey ? 0 : totalPoints,
          moduleName: i18nT('workflow:collection_filter_model'),
          modelId: model.modelId,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          cacheReadTokens: result.cacheReadTokens,
          cacheCreationTokens: result.cacheCreationTokens
        });
      }

    if (queryExtensionResult && extensionModelData) {
      const childUsage: ChatNodeUsageType = queryExtensionUsage ?? {
        totalPoints: 0,
        moduleName: i18nT('common:core.module.template.Query extension'),
        modelId: extensionModelData.modelId,
        inputTokens: queryExtensionResult.inputTokens,
        outputTokens: queryExtensionResult.outputTokens,
        cacheReadTokens: queryExtensionResult.cacheReadTokens,
        cacheCreationTokens: queryExtensionResult.cacheCreationTokens
      };
      childrenResponsePoints += childUsage.totalPoints;
      childrenResponses.push(
        createQueryExtensionChildNodeResponse({
          requestIds: [queryExtensionResult.requestId],
          usage: childUsage,
          modelName: extensionModelData.name,
          seconds: queryExtensionResult.seconds,
          query: queryExtensionResult.query,
          embeddingTokens: queryExtensionResult.embeddingTokens
        })
      );
    }
    if (imageCaptionResult && vlmModel) {
      const childUsage: ChatNodeUsageType = imageCaptionUsage ?? {
        totalPoints: 0,
        moduleName: i18nT('account_usage:image_parse'),
        modelId: vlmModel.modelId,
        inputTokens: imageCaptionResult.inputTokens,
        outputTokens: imageCaptionResult.outputTokens,
        cacheReadTokens: imageCaptionResult.cacheReadTokens,
        cacheCreationTokens: imageCaptionResult.cacheCreationTokens
      };
      childrenResponsePoints += childUsage.totalPoints;
      childrenResponses.push(
        createImageCaptionChildNodeResponse({
          requestIds: imageCaptionResult.requestIds,
          usage: childUsage,
          modelName: vlmModel.name,
          seconds: imageCaptionResult.seconds,
          queries: imageCaptionResult.queries
        })
      );
    }
    if (isStoppingAfterSearch) {
      if (nodeUsages.length > 0) {
        props.usagePush(nodeUsages);
        settledSearchUsage = true;
      }
      return {};
    }
    // 子 LLM 响应已经分别记录积分，父知识库响应只保留自身检索消耗。
    const totalPoints =
      nodeUsages.reduce((acc, item) => acc + item.totalPoints, 0) - childrenResponsePoints;
    if (nodeUsages.length > 0) {
      props.usagePush(nodeUsages);
      settledSearchUsage = true;
    }

    // 工作流输出变量与工具响应一律剥离内部 externalTargetFingerprint；nodeResponse.quoteList 保留供 DB quoteAuth 落库并由出站层裁剪。
    const publicSearchRes = searchRes.map((item) => stripExternalTargetFingerprint(item));

    return {
      data: {
        quoteQA: publicSearchRes
      },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        totalPoints,
        datasetQueries: [...textQueries, ...imageQueries],
        embeddingModel:
          uniqueVectorModels.length > 0
            ? uniqueVectorModels.map((item) => item.name).join(', ')
            : undefined,
        embeddingTokens,
        similarity: usingSimilarityFilter ? similarity : undefined,
        limit,
        searchMode,
        embeddingWeight:
          searchMode === DatasetSearchModeEnum.mixedRecall ? embeddingWeight : undefined,
        // Rerank
        ...(searchUsingReRank && {
          rerankModel: rerankModelData?.name,
          rerankWeight: effectiveRerankWeight,
          reRankInputTokens
        }),
        searchUsingReRank,
        ...(autoCollectionFilterMatch ? { collectionFilterMatch: autoCollectionFilterMatch } : {}),
        ...(childrenResponses.length > 0 ? { childrenResponses } : {}),
        // Results
        quoteList: searchRes,
        // 融合候选集快照，仅在重排开启且未超过上限时由检索层产出，便于日志详情对比召回与重排结果
        ...(retrievalResults?.length ? { retrievalResults } : {})
      },
      [DispatchNodeResponseKeyEnum.toolResponse]:
        publicSearchRes.length > 0 ? formatDatasetSearchToolResponse(publicSearchRes) : 'No results'
    };
  } catch (error) {
    // 混合召回、图片描述、查询扩展或重排任一前置阶段已产生消耗时，即使后续失败或取消也要恰好结算一次。
    if (!settledSearchUsage && searchUsageCollector) {
      const settledUsages = searchUsageCollector.toChatNodeUsages({
        embeddingModuleName: node.name
      });
      if (settledUsages.length > 0) {
        props.usagePush(settledUsages);
        settledSearchUsage = true;
      }
    }
    if (isWorkflowStopping()) {
      return {};
    }
    if (isDatasetResourceMissingError(error)) {
      logger.warn('Dataset search dispatch failed', { error });
    } else {
      logger.error('Dataset search dispatch failed', { error });
    }
    return getNodeErrResponse({ error });
  }
};
