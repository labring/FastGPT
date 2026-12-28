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
import {
  prepareExternalDatasetSearchTargets,
  recallPreparedExternalDatasets,
  truncateExternalChunksByTokenLimit,
  type PreparedExternalDatasetTarget
} from '../externalDataset';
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

export type SearchDatasetDataInternalProps = SearchDatasetDataProps & {
  /** 已由入口层完成插件解析与能力门禁校验的外部知识库目标，避免重复查询插件详情。 */
  preparedExternalTargets?: PreparedExternalDatasetTarget[];
};

/**
 * 执行默认知识库召回主流程（单轨多源联合检索管道）：
 * 1. 前置共享：统一生成一次 `imageCaptionQueries` 共享给全部原生模型组；
 * 2. 统一并行召回：原生库按 Embedding 模型分组交由 `multiQueryRecall`，外部只读库经 `recallPreparedExternalDatasets` 同轨并行；
 * 3. 融合精排：单源直通零回归；跨源（多 Embedding / 多外部库 / 原生 + 外部）经 RRF 预融合后强制重排（跳过异构裸余弦阈值过滤），最后按预算截断并仅对原生分块执行同义词与图片签名后处理。
 */
export async function searchDatasetData(
  props: SearchDatasetDataInternalProps
): Promise<SearchDatasetDataResponse> {
  const {
    teamId,
    tmbId,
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
    externalDatasets = [],
    externalFilter,
    externalSimilarity,
    strictExternalImageGate = true,
    preparedExternalTargets,
    collectionFilterMatch,
    metadataFilterEnabled,
    readableCollectionIdList,
    stopSignal,
    onStageUsage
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

  // Stage 0: 外部目标未预检时先执行能力门禁与凭据准备，避免触发无效图片描述或向量检索。
  const nativeGroupSpecs =
    datasetIds.length > 0 && model
      ? buildNativeRecallGroupSpecs({
          searchMode,
          datasetIds,
          model,
          datasetModels
        })
      : [];
  const nativeDatasetIds = Array.from(new Set(nativeGroupSpecs.flatMap((spec) => spec.datasetIds)));
  const resolvedExternalTargets =
    preparedExternalTargets ??
    (externalDatasets.length > 0
      ? await prepareExternalDatasetSearchTargets({
          datasets: externalDatasets,
          textQueries,
          imageQueries,
          filter: externalFilter,
          strictImageGate: strictExternalImageGate,
          hasNativeDatasets: nativeDatasetIds.length > 0
        })
      : []);

  const totalSourceCount = nativeGroupSpecs.length + resolvedExternalTargets.length;
  const isMultiSource = totalSourceCount >= 2;
  const hasExternalDatasets = resolvedExternalTargets.length > 0;
  const isPureExternal = nativeDatasetIds.length === 0 && hasExternalDatasets;
  // 多源（多 Embedding / 多外部库 / 原生 + 外部）文本检索强制要求重排模型，禁止静默降级为未重排结果。
  if (isMultiSource && reRankQuery && (!inputUsingReRank || !rerankModel)) {
    throw createMultiEmbeddingRerankError(!inputUsingReRank ? 'disabled' : 'unconfigured');
  }

  // Stage 1: 图片先尝试转成文本描述，全请求只生成一次并共享给所有原生分组。
  const runImageCaption = () =>
    getImageCaptionQueries({
      vlmModel: nativeDatasetIds.length > 0 ? vlmModel : undefined,
      imageQueries,
      userKey,
      teamId,
      stopSignal
    });
  const imageCaptionQueries =
    nativeDatasetIds.length > 0 && vlmModel && imageQueries.length > 0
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
  if (imageCaptionResult) {
    onStageUsage?.({ imageCaptionResult });
  }
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({ imageCaptionResult });
  }

  // Stage 2: 同轨并行执行原生多组召回与外部知识库插件召回；任一分支报错立即中止另一分支。
  const { embeddingLimit, fullTextLimit } = countRecallLimit(searchMode);
  const hasNativeTask = nativeGroupSpecs.length > 0 && nativeDatasetIds.length > 0;
  const hasExternalTask = resolvedExternalTargets.length > 0;
  const stageAbortController = hasNativeTask && hasExternalTask ? new AbortController() : undefined;
  const stageSignal = stageAbortController?.signal ?? stopSignal;
  const onExternalAbort = () => stageAbortController?.abort(stopSignal?.reason);
  if (stageAbortController && stopSignal) {
    if (stopSignal.aborted) {
      stageAbortController.abort(stopSignal.reason);
      return buildAbortedSearchResponse({ imageCaptionResult });
    }
    stopSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let hasStageError = false;
  let firstStageError: unknown;
  const recordStageError = (error: unknown) => {
    if (stopSignal?.aborted) return;
    if (!hasStageError) {
      hasStageError = true;
      firstStageError = error;
      stageAbortController?.abort(error);
    }
  };

  let embeddingTokens = 0;
  let embeddingUsages: DatasetSearchEmbeddingUsage[] = [];
  let textEmbeddingRecallResults: SearchDataResponseItemType[] = [];
  let imageCaptionEmbeddingRecallResults: SearchDataResponseItemType[] = [];
  let imageVectorRecallResults: SearchDataResponseItemType[] = [];
  let textFullTextRecallResults: SearchDataResponseItemType[] = [];
  let imageCaptionFullTextRecallResults: SearchDataResponseItemType[] = [];
  let externalRecallLists: SearchDataResponseItemType[][] = [];
  let usingPluginScoreThreshold = false;

  const externalQueryText = textQueries
    .map((q) => q.trim())
    .filter(Boolean)
    .join('\n');

  const stageTasks: Promise<void>[] = [];

  if (hasNativeTask) {
    stageTasks.push(
      (async () => {
        try {
          const nativeRes = await multiQueryRecall({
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
            stopSignal: stageSignal,
            onEmbeddingUsage: (usage) => onStageUsage?.({ embeddingUsages: [usage] })
          });
          embeddingTokens = nativeRes.tokens;
          embeddingUsages = nativeRes.embeddingUsages;
          textEmbeddingRecallResults = nativeRes.textEmbeddingRecallResults;
          imageCaptionEmbeddingRecallResults = nativeRes.imageCaptionEmbeddingRecallResults;
          imageVectorRecallResults = nativeRes.imageVectorRecallResults;
          textFullTextRecallResults = nativeRes.textFullTextRecallResults;
          imageCaptionFullTextRecallResults = nativeRes.imageCaptionFullTextRecallResults;
        } catch (error) {
          if (stopSignal?.aborted || stageAbortController?.signal.aborted) return;
          recordStageError(error);
        }
      })()
    );
  }

  if (hasExternalTask) {
    stageTasks.push(
      (async () => {
        try {
          const externalRes = await recallPreparedExternalDatasets({
            targets: resolvedExternalTargets,
            teamId,
            tmbId,
            query: externalQueryText,
            imageQueries,
            limit: maxTokens,
            topk,
            similarity: !isMultiSource && !usingReRank ? externalSimilarity : undefined,
            rerankCandidateNum,
            isMultiSource,
            stopSignal: stageSignal
          });
          externalRecallLists = externalRes.lists;
          usingPluginScoreThreshold = externalRes.usingPluginScoreThreshold;
        } catch (error) {
          if (stopSignal?.aborted || stageAbortController?.signal.aborted) return;
          recordStageError(error);
        }
      })()
    );
  }

  try {
    await Promise.all(stageTasks);
  } finally {
    if (stageAbortController) {
      stopSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  if (hasStageError) {
    throw firstStageError;
  }

  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({ embeddingTokens, embeddingUsages, imageCaptionResult });
  }

  // Stage 3: 合并原生向量/全文召回与各外部知识库召回（单路时 concatWeightedRecallLists 原生直通零回归）。
  const nativeTextRecallResults = hasNativeTask
    ? concatWeightedRecallLists([
        { weight: embeddingWeight, list: textEmbeddingRecallResults },
        { weight: 1 - embeddingWeight, list: textFullTextRecallResults }
      ])
    : [];
  const mergedTextRecallInputs = [
    ...(nativeTextRecallResults.length > 0 ? [{ weight: 1, list: nativeTextRecallResults }] : []),
    ...externalRecallLists.filter((list) => list.length > 0).map((list) => ({ weight: 1, list }))
  ];
  const textRecallResults = concatWeightedRecallLists(mergedTextRecallInputs).map(
    (item, index) => ({
      ...item,
      // 记录候选在“重排前文本召回序列”中的位置（0 起步）。重排会改变顺序，调用方需要
      // 该字段对比召回与重排；retrievalResults 快照与最终 quoteList 都复用这里的对象。
      retrievalRank: index
    })
  );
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
    throwOnError: isMultiSource,
    onUsage: (inputTokens) => onStageUsage?.({ reRankInputTokens: inputTokens }),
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
      const { results: scoreFilter, usingSimilarityFilter: localUsingSimilarityFilter } =
        filterSearchResultsByScore({
          data: filterSameDataResults,
          usingReRank: finalUsingReRank,
          isAutoReRank,
          searchMode,
          similarity,
          disableEmbeddingSimilarityFilter: isMultiSource || isPureExternal
        });
      const nextUsingSimilarityFilter =
        localUsingSimilarityFilter || (!finalUsingReRank && usingPluginScoreThreshold);

      // topk 优先且不计 token；凡含外部知识库（纯外部及跨源混选）均统一执行严格 token 预算截断，防止超长首块突破 maxTokens。
      const filteredResults = hasExternalDatasets
        ? await truncateExternalChunksByTokenLimit({
            items: scoreFilter,
            limit: maxTokens,
            topk
          })
        : topk === undefined
          ? await filterDatasetDataByMaxTokens(scoreFilter, maxTokens)
          : scoreFilter.slice(0, topk);
      if (stopSignal?.aborted) {
        return {
          finalResult: [] as SearchDataResponseItemType[],
          usingSimilarityFilter: false
        };
      }
      // 同义词只装饰最终入选的原生分块：按 nativeDatasetIds 隔离，外部库分块自动跳过。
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
      // Step 8: 仅对原生分块签发 dataset S3 短链，外部库正文绝不做本地对象 key 重写。
      let formatted: SearchDataResponseItemType[];
      if (nativeDatasetIds.length > 0) {
        const nativeIndices: number[] = [];
        const nativeInputs: Array<{ q: string; a?: string; imageId?: string }> = [];
        decoratedFinal.forEach((item, index) => {
          if (!item.isExternalDataset) {
            nativeIndices.push(index);
            nativeInputs.push({ q: item.q, a: item.a, imageId: item.imageId });
          }
        });
        const formattedNativeValues =
          nativeInputs.length > 0
            ? await formatDatasetDataValues(nativeInputs, { datasetIds: nativeDatasetIds })
            : [];
        const formattedNativeByIndex = new Map(
          nativeIndices.map((itemIndex, i) => [itemIndex, formattedNativeValues[i]!])
        );
        formatted = decoratedFinal.map((item, index) => {
          const result = { ...item };
          delete result.imageId;
          const nativeFormatted = formattedNativeByIndex.get(index);
          return nativeFormatted ? { ...result, ...nativeFormatted } : result;
        });
      } else {
        formatted = decoratedFinal.map((item) => {
          const result = { ...item };
          delete result.imageId;
          return result;
        });
      }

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
