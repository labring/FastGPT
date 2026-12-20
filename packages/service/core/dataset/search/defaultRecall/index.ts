import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetSearchModeEnum,
  DatasetSearchModeMap
} from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import type { SearchDatasetDataProps, SearchDatasetDataResponse } from '../type';
import { formatDatasetDataValues } from '../../data/controller';
import { getImageCaptionQueries } from './imageCaption';
import { multiQueryRecall } from './multiQueryRecall';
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
 * 执行默认知识库召回主流程。
 *
 * 这条链路可以按“补充 query -> 多路召回 -> 分组融合 -> 精排/过滤 -> 输出格式化”理解：
 * 1. 输入阶段：`textQueries` 是已经完成 query extension 的文本问题；`imageQueries` 是图片
 *    URL 或 FastGPT 内部对象 key。图片会先尝试生成 caption，把图片补成一条可搜索的文本 query。
 * 2. 召回阶段：文本 query 与图片 caption 走 embedding/full-text 召回；原始图片在 embedding
 *    模型支持图片时额外走图片向量召回。任一图片处理失败只丢弃该图片路径，不影响其他 query。
 * 3. 融合阶段：先分别合并“用户文本”“图片 caption”“图片向量”三类结果，再按图文混合权重合成
 *    最终候选集；这样文本搜索保持主导，图片结果作为视觉补充，纯图片搜索则由图片结果主导。
 * 4. 精排与过滤阶段：rerank 只作用于用户文本召回，避免文本 rerank 误伤视觉相似结果；最终统一做
 *    去重、相似度阈值过滤和条数/token 预算裁剪。
 * 5. 输出阶段：只在返回前把 chunk 内容里的内部图片 key 替换为预览 URL，避免动态 URL 干扰中间去重
 *    和召回融合。
 */
export async function searchDatasetData(
  props: SearchDatasetDataProps
): Promise<SearchDatasetDataResponse> {
  const {
    teamId: rawTeamId,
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
    rerankModel,
    rerankWeight = 0.5,
    rerankCandidateNum,
    datasetIds: rawDatasetIds = [],
    collectionFilterMatch,
    metadataFilterEnabled,
    readableCollectionIdList: rawReadableCollectionIdList,
    stopSignal
  } = props;
  const teamId = normalizeEntityId(String(rawTeamId));
  const datasetIds = Array.from(new Set(rawDatasetIds.map((id) => normalizeEntityId(String(id)))));
  const readableCollectionIdList =
    rawReadableCollectionIdList !== undefined
      ? Array.from(new Set(rawReadableCollectionIdList.map((id) => normalizeEntityId(String(id)))))
      : undefined;

  const searchMode = DatasetSearchModeMap[inputSearchMode]
    ? inputSearchMode
    : DatasetSearchModeEnum.embedding;
  const usingReRank = inputUsingReRank && !!reRankQuery && !!rerankModel;
  const buildAbortedSearchResponse = ({
    embeddingTokens = 0,
    reRankInputTokens = 0,
    imageCaptionResult
  }: {
    embeddingTokens?: number;
    reRankInputTokens?: number;
    imageCaptionResult?: SearchDatasetDataResponse['imageCaptionResult'];
  } = {}): SearchDatasetDataResponse => ({
    searchRes: [],
    embeddingTokens,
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

  // Step 1: 图片先尝试转成文本描述。caption 会作为普通文本 query 参与后续召回，
  // 这样即使 embedding 模型不支持图片，也能通过 VLM 描述获得一条文本检索路径。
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

  // Step 2: 根据搜索模式决定两条召回链路各自取多少候选。
  // embedding/full-text/mixed 三种模式最终都走同一个 multiQueryRecall，便于统一过滤集合范围。
  const { embeddingLimit, fullTextLimit } = countRecallLimit(searchMode);
  const {
    textEmbeddingRecallResults,
    imageCaptionEmbeddingRecallResults,
    imageVectorRecallResults,
    textFullTextRecallResults,
    imageCaptionFullTextRecallResults,
    tokens: embeddingTokens
  } = await multiQueryRecall({
    teamId,
    datasetIds,
    model,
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
    return buildAbortedSearchResponse({ embeddingTokens, imageCaptionResult });
  }

  // Step 3: 先在同一语义来源内融合。
  // 用户文本召回由 text embedding 与 text full-text 融合；图片描述同理，
  // 原始图片向量召回先独立保留，后面再和 caption 召回合并。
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
    stopSignal
  });
  if (stopSignal?.aborted) {
    return buildAbortedSearchResponse({
      embeddingTokens,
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
          searchMode,
          similarity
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
      // 同义词只装饰最终入选结果：被前面过滤掉的候选不会产生 alias 查询。
      // 问题侧映射只扫「用户原始问题」（rawQueries）：textQueries 已过 query extension，
      // 扩展模型生成的同义词和「原词出现在分块正文或用户问题里」的装饰语义无关，
      // 带进来会让模型看到用户没提过的术语对应关系。未传 rawQueries 的旧入口回退到
      // textQueries，保持原行为。
      const decoratedFinal = await attachSynonymMappingsToSearchResults({
        teamId,
        datasetIds,
        results: filteredResults,
        queries: rawQueries.length > 0 ? rawQueries : textQueries
      });
      if (stopSignal?.aborted) {
        return {
          finalResult: [] as SearchDataResponseItemType[],
          usingSimilarityFilter: false
        };
      }
      // Step 8: 返回前一次收集最终结果中的 q、a、imageId，并批量签发唯一 dataset 对象 key。
      // 最终输出不暴露仅供格式化使用的 imageId。
      // 白名单绑定本次召回授权的 datasetIds：结果里内嵌的外库图片 key 不签发短链，
      // 避免检索输出成为跨库预览签名的旁路。
      const formattedValues = await formatDatasetDataValues(
        decoratedFinal.map(({ q, a, imageId }) => ({ q, a, imageId })),
        { datasetIds }
      );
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
      reRankInputTokens,
      imageCaptionResult
    });
  }

  return {
    searchRes: finalResult,
    embeddingTokens,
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
