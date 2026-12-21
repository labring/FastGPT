import {
  DatasetSearchModeEnum,
  DatasetSearchModeMap
} from '@fastgpt/global/core/dataset/constants';
import { createMultiEmbeddingRerankError } from '@fastgpt/global/core/dataset/search/utils';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import type {
  DatasetSearchEmbeddingUsage,
  SearchDatasetDataProps,
  SearchDatasetDataResponse
} from '../type';
import { formatDatasetDataValues } from '../../data/controller';
import { getImageCaptionQueries } from './imageCaption';
import { buildNativeRecallGroupSpecs, multiQueryRecall } from './multiQueryRecall';
import { reRankSearchResults } from './rerank';
import {
  concatWeightedRecallLists,
  filterSearchResultsByScore,
  removeDuplicateSearchResults
} from './result';
import { countRecallLimit, filterDatasetDataByMaxTokens } from './utils';
import { attachSynonymMappingsToSearchResults } from '../../synonym/searchResult';
import { serviceEnv } from '../../../../env';
import {
  recordDatasetSearchCandidateCount,
  trackDatasetSearchStage
} from '../../../../common/opsPerf/datasetSearch';

/**
 * 执行默认知识库召回主流程（单轨多分组检索管道）：
 * 1. 前置共享：统一生成一次 `imageCaptionQueries` 共享给全部模型组；
 * 2. 统一召回：按 Embedding 模型分组交由 `multiQueryRecall` 单轨并行执行（共享 1 次集合过滤与全局全文召回）；
 * 3. 融合精排：单组直通零回归；跨组经 RRF 预融合后强制重排（跳过异构裸余弦阈值过滤），最后按预算截断并做后处理。
 */
export async function searchDatasetData(
  props: SearchDatasetDataProps
): Promise<SearchDatasetDataResponse> {
  const {
    teamId,
    reRankQuery,
    textQueries,
    imageQueries = [],
    rawQueries = [],
    userKey,
    model,
    vlmModel,
    similarity = 0,
    limit: maxTokens,
    topk,
    searchMode: inputSearchMode = DatasetSearchModeEnum.embedding,
    embeddingWeight = 0.5,
    usingReRank: inputUsingReRank = false,
    isAutoReRank = false,
    rerankModel,
    rerankWeight = 0.5,
    rerankCandidateNum,
    datasetIds = [],
    datasetModels,
    collectionFilterMatch,
    metadataFilterEnabled,
    readableCollectionIdList,
    stopSignal
  } = props;

  const searchMode = DatasetSearchModeMap[inputSearchMode]
    ? inputSearchMode
    : DatasetSearchModeEnum.embedding;
  const usingReRank = inputUsingReRank && !!reRankQuery && !!rerankModel;
  const buildAbortedSearchResponse = ({
    embeddingTokens = 0,
    embeddingUsages = [],
    reRankInputTokens = 0,
    imageCaptionResult
  }: {
    embeddingTokens?: number;
    embeddingUsages?: DatasetSearchEmbeddingUsage[];
    reRankInputTokens?: number;
    imageCaptionResult?: SearchDatasetDataResponse['imageCaptionResult'];
  } = {}): SearchDatasetDataResponse => ({
    searchRes: [],
    embeddingTokens,
    embeddingUsages,
    reRankInputTokens,
    searchMode,
    limit: maxTokens,
    similarity,
    usingReRank: reRankInputTokens > 0,
    usingSimilarityFilter: false,
    imageCaptionResult
  });
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse();
  }

  // Stage 1: 图片先尝试转成文本描述，全请求只生成一次并共享给所有分组。
  const runImageCaption = () =>
    getImageCaptionQueries({
      vlmModel,
      imageQueries,
      userKey,
      teamId,
      stopSignal
    });
  const imageCaptionQueries =
    vlmModel && imageQueries.length > 0
      ? await trackDatasetSearchStage('imageCaption', runImageCaption)
      : await runImageCaption();

  // caption 结果需要回传给工作流计费与响应详情；没有生成出有效描述时不输出该段。
  const hasImageCaptionUsage =
    imageCaptionQueries.inputTokens > 0 || imageCaptionQueries.outputTokens > 0;
  const imageCaptionResult: SearchDatasetDataResponse['imageCaptionResult'] =
    imageCaptionQueries.model && (imageCaptionQueries.queries.length > 0 || hasImageCaptionUsage)
      ? {
          model: imageCaptionQueries.model,
          inputTokens: imageCaptionQueries.inputTokens,
          outputTokens: imageCaptionQueries.outputTokens,
          cacheReadTokens: imageCaptionQueries.cacheReadTokens,
          cacheCreationTokens: imageCaptionQueries.cacheCreationTokens,
          requestIds: imageCaptionQueries.requestIds,
          seconds: imageCaptionQueries.seconds,
          usedUserOpenAIKey: imageCaptionQueries.usedUserOpenAIKey,
          queries: imageCaptionQueries.queries
        }
      : undefined;
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({ imageCaptionResult });
  }

  // Stage 2: 按搜索模式与 Embedding 模型构造分组，统一交由 multiQueryRecall 单轨执行。
  const { embeddingLimit, fullTextLimit } = countRecallLimit(searchMode);
  const nativeGroupSpecs = buildNativeRecallGroupSpecs({
    searchMode,
    datasetIds,
    model,
    datasetModels
  });
  const isMultiGroup = nativeGroupSpecs.length >= 2;
  // 跨模型非全文文本检索强制要求重排模型，禁止静默降级为未重排结果（保留纯图、全文、单模型与取消语义）。
  if (isMultiGroup && reRankQuery && (!inputUsingReRank || !rerankModel)) {
    throw createMultiEmbeddingRerankError(!inputUsingReRank ? 'disabled' : 'unconfigured');
  }
  const nativeDatasetIds = Array.from(new Set(nativeGroupSpecs.flatMap((spec) => spec.datasetIds)));

  const {
    tokens: embeddingTokens,
    embeddingUsages,
    textEmbeddingRecallResults,
    imageCaptionEmbeddingRecallResults,
    imageVectorRecallResults,
    textFullTextRecallResults,
    imageCaptionFullTextRecallResults
  } = await multiQueryRecall({
    teamId,
    datasetIds: nativeDatasetIds,
    groups: nativeGroupSpecs,
    imageQueries,
    collectionFilterMatch,
    metadataFilterEnabled,
    readableCollectionIdList,
    embeddingLimit,
    fullTextLimit,
    textQueries,
    imageCaptionQueries: imageCaptionQueries.queries,
    stopSignal
  });
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({ embeddingTokens, embeddingUsages, imageCaptionResult });
  }

  // Stage 3: 合并向量与全文召回（单路时 concatWeightedRecallLists 原生直通零回归）。
  const textRecallResults = concatWeightedRecallLists([
    { weight: embeddingWeight, list: textEmbeddingRecallResults },
    { weight: 1 - embeddingWeight, list: textFullTextRecallResults }
  ]).map((item, index) => ({
    ...item,
    // 记录候选在“重排前文本召回序列”中的位置（0 起步）。重排会改变顺序，调用方需要
    // 该字段对比召回与重排；retrievalResults 快照与最终 quoteList 都复用这里的对象。
    retrievalRank: index
  }));
  const imageCaptionRecallResults = concatWeightedRecallLists([
    { weight: embeddingWeight, list: imageCaptionEmbeddingRecallResults },
    { weight: 1 - embeddingWeight, list: imageCaptionFullTextRecallResults }
  ]);

  // 重排前取快照：保存 textRecallResults，即重排前的文本召回候选集，
  // 仅用于日志详情对比召回与重排。仅重排开启时产出，避免未开启重排时切了切片又没人用。
  // 上限由部署环境变量 RETRIEVAL_RESULTS_LIMIT 控制，0 表示不产出。
  const retrievalLimit = serviceEnv.RETRIEVAL_RESULTS_LIMIT;
  const retrievalResults =
    usingReRank && retrievalLimit > 0 ? textRecallResults.slice(0, retrievalLimit) : undefined;

  // Step 4: rerank 只处理文本召回。
  // 图片向量结果和 caption 结果仍按 RRF 融合，避免用文本 rerank 把视觉相似结果误杀。
  const {
    results: textRerankRecallResults,
    inputTokens: reRankInputTokens,
    usingReRank: finalUsingReRank
  } = await reRankSearchResults({
    teamId,
    usingReRank,
    textRecallResults,
    rerankModel,
    query: reRankQuery,
    rerankWeight,
    rerankCandidateNum,
    throwOnError: isMultiGroup,
    stopSignal
  });
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({
      embeddingTokens,
      embeddingUsages,
      reRankInputTokens,
      imageCaptionResult
    });
  }

  const { finalResult, usingSimilarityFilter } = await trackDatasetSearchStage(
    'postProcess',
    async () => {
      const hasTextQuery = textQueries.some((item) => item.trim());
      // Step 5: 合并图片侧结果。caption 是图片的文本解释，权重低于原始图片向量；
      // 但当模型不支持图片向量时，caption 仍能单独提供图片相关召回。
      const imageRecallResults = concatWeightedRecallLists([
        {
          weight: imageCaptionRecallResults.length > 0 ? 0.3 : 0,
          list: imageCaptionRecallResults
        },
        {
          weight: imageVectorRecallResults.length > 0 ? 0.7 : 0,
          list: imageVectorRecallResults
        }
      ]);
      // Step 6: 合并文本侧与图片侧结果。
      // 纯图片搜索时图片结果权重为 1；图文混合搜索时，文本问题保持主导，图片作为补充约束。
      const rrfConcatResults = concatWeightedRecallLists([
        {
          weight: textRerankRecallResults.length > 0 ? 1 : 0,
          list: textRerankRecallResults
        },
        {
          weight: imageRecallResults.length > 0 ? (hasTextQuery ? 0.7 : 1) : 0,
          list: imageRecallResults
        }
      ]);

      // Step 7: 最终过滤顺序固定为：同内容去重 -> 相似度阈值 -> 条数或 token 预算。
      // 先去重可以避免同一 chunk 因多路召回重复占用相似度过滤和 token 预算。
      const filterSameDataResults = removeDuplicateSearchResults(rrfConcatResults);
      recordDatasetSearchCandidateCount(filterSameDataResults.length);
      const { results: scoreFilter, usingSimilarityFilter: nextUsingSimilarityFilter } =
        filterSearchResultsByScore({
          data: filterSameDataResults,
          usingReRank: finalUsingReRank,
          isAutoReRank,
          searchMode,
          similarity,
          disableEmbeddingSimilarityFilter: isMultiGroup
        });

      // topk 优先且不计 token；截断发生在同义词装饰和图片签名前，避免处理未入选结果。
      const filteredResults =
        topk === undefined
          ? await filterDatasetDataByMaxTokens(scoreFilter, maxTokens)
          : scoreFilter.slice(0, topk);
      if (stopSignal?.aborted) {
        return {
          finalResult: [] as SearchDataResponseItemType[],
          usingSimilarityFilter: false
        };
      }
      // 同义词只装饰最终入选的原生分块：按 nativeDatasetIds 隔离，后续外部库分块自动跳过。
      // 问题侧映射只扫「用户原始问题」（rawQueries）：textQueries 已过 query extension，
      // 扩展模型生成的同义词和「原词出现在分块正文或用户问题里」的装饰语义无关，
      // 带进来会让模型看到用户没提过的术语对应关系。未传 rawQueries 的旧入口回退到
      // textQueries，保持原行为。
      const decoratedFinal =
        nativeDatasetIds.length > 0
          ? await attachSynonymMappingsToSearchResults({
              teamId,
              datasetIds: nativeDatasetIds,
              results: filteredResults,
              queries: rawQueries.length > 0 ? rawQueries : textQueries
            })
          : filteredResults;
      if (stopSignal?.aborted) {
        return {
          finalResult: [] as SearchDataResponseItemType[],
          usingSimilarityFilter: false
        };
      }
      // Step 8: 返回前一次收集最终结果中的 q、a、imageId，并批量签发唯一 dataset 对象 key。
      // 最终输出不暴露仅供格式化使用的 imageId。
      // 白名单绑定本次召回授权的原生 nativeDatasetIds：外库与非原生图片 key 不签发短链。
      const formattedValues =
        nativeDatasetIds.length > 0
          ? await formatDatasetDataValues(
              decoratedFinal.map(({ q, a, imageId }) => ({ q, a, imageId })),
              { datasetIds: nativeDatasetIds }
            )
          : decoratedFinal.map(({ q, a }) => ({ q, a }));
      const formatted = decoratedFinal.map((item, index) => {
        const result = { ...item };
        delete result.imageId;
        return {
          ...result,
          ...formattedValues[index]!
        };
      });

      return { finalResult: formatted, usingSimilarityFilter: nextUsingSimilarityFilter };
    }
  );

  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({
      embeddingTokens,
      embeddingUsages,
      reRankInputTokens,
      imageCaptionResult
    });
  }

  return {
    searchRes: finalResult,
    embeddingTokens,
    embeddingUsages,
    reRankInputTokens,
    searchMode,
    limit: maxTokens,
    similarity,
    usingReRank: finalUsingReRank,
    usingSimilarityFilter,
    imageCaptionResult,
    retrievalResults
  };
}
