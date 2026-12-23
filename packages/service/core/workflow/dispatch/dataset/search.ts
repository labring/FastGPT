import { modelCallCharges, expandUsageCalls } from '@fastgpt/global/support/wallet/usage/tools';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { isProVersion } from '../../../../common/system/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { getChatItemTextContent } from '@fastgpt/global/core/chat/utils';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import type { NodeOutputKeyEnum, NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';

import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { SelectedDatasetType } from '@fastgpt/global/core/workflow/type/io';
import { type ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { pushTrack } from '../../../../common/middle/tracks/utils';
import { resolveReadableCollectionIds } from '../../../../support/permission/collection/auth';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { defaultSearchDatasetData } from '../../../dataset/search';
import { filterDatasetsByTmbId } from '../../../dataset/utils';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { isWorkflowResourceError, loadWorkflowDatasetResources } from '../../resource/service';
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

  [NodeInputKeyEnum.collectionFilterMatch]: string;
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
    const {
      vectorModel,
      datasetModels,
      uniqueVectorModels,
      vlmModel,
      rerankModel: rerankModelData,
      isAutoReRank,
      effectiveUsingReRank,
      effectiveRerankWeight,
      effectiveRerankCandidateNum,
      extensionModel: extensionModelData
    } = await resolveWorkflowDatasetSearchModels({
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

    // start search
    const searchData = {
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
      datasetIds: resolvedDatasetIds,
      searchMode,
      embeddingWeight,
      usingReRank: effectiveUsingReRank,
      isAutoReRank,
      rerankModel: rerankModelData,
      rerankWeight: effectiveRerankWeight,
      rerankCandidateNum: effectiveRerankCandidateNum,
      collectionFilterMatch,
      metadataFilterEnabled: isProVersion(),
      readableCollectionIdList,
      stopSignal: WorkflowContext.getStore()?.stopSignal
    };
    const {
      searchRes,
      embeddingTokens,
      embeddingUsages,
      reRankInputTokens,
      usingSimilarityFilter,
      usingReRank: searchUsingReRank,
      retrievalResults,
      queryExtensionResult,
      imageCaptionResult
    } = await defaultSearchDatasetData({
      ...searchData,
      datasetSearchUsingExtensionQuery,
      datasetSearchExtensionModel: extensionModelData,
      datasetSearchExtensionBg,
      userKey: externalProvider.openaiAccount
    });
    const isStoppingAfterSearch = isWorkflowStopping();
    if (!isStoppingAfterSearch) {
      pushTrack.datasetSearch({ datasetIds: resolvedDatasetIds, teamId });
    }
    // count bill results
    const nodeUsages: ChatNodeUsageType[] = [];
    const childrenResponses: ChatHistoryItemResType[] = [];
    let childrenResponsePoints = 0;
    {
      // 1. Search vector（多 Embedding 模型按模型精确分账）
      const resolvedEmbeddingUsages =
        embeddingUsages ??
        (embeddingTokens > 0 ? [{ model: vectorModel, inputTokens: embeddingTokens }] : []);
      for (const usage of resolvedEmbeddingUsages) {
        const { totalPoints: embeddingTotalPoints } = formatModelChars2Points({
          model: usage.model,
          inputTokens: usage.inputTokens
        });
        nodeUsages.push({
          itemType: UsageItemTypeEnum.embedding,
          datasetId: usageDatasetId,
          totalPoints: embeddingTotalPoints,
          moduleName: node.name,
          modelId: usage.model.modelId,
          inputTokens: usage.inputTokens
        });
      }
      // 2. Rerank
      if (searchUsingReRank && rerankModelData) {
        const { totalPoints: reRankTotalPoints } = formatModelChars2Points({
          model: rerankModelData,
          inputTokens: reRankInputTokens
        });
        nodeUsages.push({
          itemType: UsageItemTypeEnum.rerank,
          datasetId: usageDatasetId,
          totalPoints: reRankTotalPoints,
          moduleName: i18nT('account_usage:rerank'),
          modelId: rerankModelData.modelId,
          inputTokens: reRankInputTokens
        });
      }
      // 3. Query extension
      if (queryExtensionResult) {
        const { totalPoints } = formatModelChars2Points({
          model: extensionModelData!,
          inputTokens: queryExtensionResult.inputTokens,
          outputTokens: queryExtensionResult.outputTokens,
          cacheReadTokens: queryExtensionResult.cacheReadTokens,
          cacheCreationTokens: queryExtensionResult.cacheCreationTokens
        });
        const llmPoints = queryExtensionResult.usedUserOpenAIKey ? 0 : totalPoints;
        const queryExtensionUsage: ChatNodeUsageType = {
          totalPoints: llmPoints,
          itemType: UsageItemTypeEnum.queryExtension,
          datasetId: usageDatasetId,
          moduleName: i18nT('common:core.module.template.Query extension'),
          modelId: extensionModelData?.modelId,
          inputTokens: queryExtensionResult.inputTokens,
          outputTokens: queryExtensionResult.outputTokens,
          cacheReadTokens: queryExtensionResult.cacheReadTokens,
          cacheCreationTokens: queryExtensionResult.cacheCreationTokens
        };
        nodeUsages.push(
          ...expandUsageCalls({
            ...queryExtensionUsage,
            calls: modelCallCharges(queryExtensionResult, queryExtensionUsage.totalPoints)
          })
        );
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

        const { totalPoints: embeddingPoints } = formatModelChars2Points({
          model: vectorModel,
          inputTokens: queryExtensionResult.embeddingTokens
        });
        if (queryExtensionResult.embeddingCalled || queryExtensionResult.embeddingTokens > 0)
          nodeUsages.push({
            itemType: UsageItemTypeEnum.queryExtensionEmbedding,
            datasetId: usageDatasetId,
            totalPoints: embeddingPoints,
            moduleName: `${i18nT('account_usage:ai.query_extension_embedding')}`,
            modelId: vectorModel.modelId,
            inputTokens: queryExtensionResult.embeddingTokens
          });
      }
      // 4. Image caption
      if (imageCaptionResult) {
        const { totalPoints } = formatModelChars2Points({
          model: vlmModel!,
          inputTokens: imageCaptionResult.inputTokens,
          outputTokens: imageCaptionResult.outputTokens,
          cacheReadTokens: imageCaptionResult.cacheReadTokens,
          cacheCreationTokens: imageCaptionResult.cacheCreationTokens
        });
        const imageCaptionPoints = imageCaptionResult.usedUserOpenAIKey ? 0 : totalPoints;
        const imageCaptionUsage: ChatNodeUsageType = {
          totalPoints: imageCaptionPoints,
          itemType: UsageItemTypeEnum.imageCaption,
          datasetId: usageDatasetId,
          moduleName: i18nT('account_usage:image_parse'),
          modelId: vlmModel?.modelId,
          inputTokens: imageCaptionResult.inputTokens,
          outputTokens: imageCaptionResult.outputTokens,
          cacheReadTokens: imageCaptionResult.cacheReadTokens,
          cacheCreationTokens: imageCaptionResult.cacheCreationTokens
        };
        nodeUsages.push(
          ...expandUsageCalls({
            ...imageCaptionUsage,
            calls: modelCallCharges(imageCaptionResult, imageCaptionUsage.totalPoints)
          })
        );
        childrenResponsePoints += imageCaptionUsage.totalPoints;
        childrenResponses.push(
          createImageCaptionChildNodeResponse({
            requestIds: imageCaptionResult.requestIds,
            usage: imageCaptionUsage,
            modelName: vlmModel!.name,
            seconds: imageCaptionResult.seconds,
            queries: imageCaptionResult.queries
          })
        );
      }
    }
    if (isStoppingAfterSearch) {
      const billableUsages = nodeUsages.filter(
        (item) =>
          item.inputTokens !== undefined ||
          item.outputTokens !== undefined ||
          item.totalTokens !== undefined ||
          item.totalPoints > 0
      );
      if (billableUsages.length > 0) {
        props.usagePush(billableUsages);
      }
      return {};
    }
    // 子 LLM 响应已经分别记录积分，父知识库响应只保留自身检索消耗。
    const totalPoints =
      nodeUsages.reduce((acc, item) => acc + item.totalPoints, 0) - childrenResponsePoints;
    props.usagePush(nodeUsages);

    return {
      data: {
        quoteQA: searchRes
      },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        totalPoints,
        datasetQueries: [...textQueries, ...imageQueries],
        embeddingModel: uniqueVectorModels.map((item) => item.name).join(', '),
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
        ...(childrenResponses.length > 0 ? { childrenResponses } : {}),
        // Results
        quoteList: searchRes,
        // 融合候选集快照，仅在重排开启且未超过上限时由检索层产出，便于日志详情对比召回与重排结果
        ...(retrievalResults?.length ? { retrievalResults } : {})
      },
      [DispatchNodeResponseKeyEnum.toolResponse]:
        searchRes.length > 0 ? formatDatasetSearchToolResponse(searchRes) : 'No results'
    };
  } catch (error) {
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
