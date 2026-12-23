import { normalizeEntityId, toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { withDatasetSearchPerf } from '../../../common/opsPerf/datasetSearch';
import { getVectorCount } from '../../../common/vectorDB/controller';
import type { DefaultSearchDatasetDataProps, SearchDatasetDataResponse } from './type';
import { searchDatasetData } from './defaultRecall';
import { datasetSearchQueryExtension } from './utils';

export * from './type';

/**
 * 知识库搜索统一入口。
 *
 * 入口层负责搜索前置编排：文本 query extension（全请求仅执行 1 次）、rerank query 生成，以及后续搜索方式分发。
 * 当前只接入默认召回实现，调用方不直接依赖具体 recall 目录。
 */
export const defaultSearchDatasetData = async ({
  datasetSearchUsingExtensionQuery,
  datasetSearchExtensionModel,
  datasetSearchExtensionBg,
  userKey,
  ...props
}: DefaultSearchDatasetDataProps): Promise<SearchDatasetDataResponse> => {
  const teamId = normalizeEntityId(String(props.teamId));
  const datasetIds = toUniqueNormalizedIds(props.datasetIds);
  const textQueries = props.textQueries.map((query) => query.trim()).filter(Boolean);
  const query = textQueries.join('\n');
  const uniqueEmbeddingModels =
    props.searchMode !== DatasetSearchModeEnum.fullTextRecall && props.datasetModels?.length
      ? Array.from(
          new Map(props.datasetModels.map((item) => [item.model.modelId, item.model])).values()
        )
      : [props.model];
  const perfEmbeddingModel =
    uniqueEmbeddingModels.length > 1
      ? {
          name: Array.from(
            new Set(uniqueEmbeddingModels.map((item) => item.model || item.name).filter(Boolean))
          ).join(',')
        }
      : props.model;

  return withDatasetSearchPerf(
    {
      teamId,
      datasetIds,
      textQueries,
      queryChars: query.length,
      imageQueryCount: props.imageQueries?.length ?? 0,
      searchMode: props.searchMode,
      usingReRank: props.usingReRank,
      usingExtension: datasetSearchUsingExtensionQuery,
      embeddingModel: perfEmbeddingModel,
      rerankModel: props.rerankModel,
      extensionModel: datasetSearchExtensionModel,
      fetchVectorCount: ({ teamId, datasetId }) =>
        getVectorCount({ teamId, datasetId }, { notifyDatasetCounted: false })
    },
    async () => {
      const { searchQueries, reRankQuery, aiExtensionResult } = query
        ? await datasetSearchQueryExtension({
            query,
            llmModel: datasetSearchUsingExtensionQuery ? datasetSearchExtensionModel : undefined,
            embeddingModel: props.model,
            extensionBg: datasetSearchExtensionBg,
            histories: props.histories,
            datasetIds,
            userKey,
            teamId,
            stopSignal: props.stopSignal
          })
        : {
            searchQueries: [],
            reRankQuery: query,
            aiExtensionResult: undefined
          };

      const result = await searchDatasetData({
        ...props,
        teamId,
        datasetIds,
        userKey,
        reRankQuery,
        textQueries: searchQueries,
        // S2：同义词装饰只扫「用户原始问题」（props.textQueries 是扩展前的输入），
        // 扩展模型生成的同义词与装饰语义（原词出现在分块或用户问题中）无关。
        rawQueries: [...(props.rawQueries ?? []), ...textQueries]
      });

      return {
        ...result,
        queryExtensionResult: aiExtensionResult
          ? {
              llmModel: aiExtensionResult.llmModel,
              calls: aiExtensionResult.calls,
              requestId: aiExtensionResult.requestId,
              seconds: aiExtensionResult.seconds,
              inputTokens: aiExtensionResult.inputTokens,
              outputTokens: aiExtensionResult.outputTokens,
              cacheReadTokens: aiExtensionResult.cacheReadTokens,
              cacheCreationTokens: aiExtensionResult.cacheCreationTokens,
              usedUserOpenAIKey: aiExtensionResult.usedUserOpenAIKey,
              embeddingModel: aiExtensionResult.embeddingModel,
              embeddingCalled: aiExtensionResult.embeddingCalled,
              embeddingTokens: aiExtensionResult.embeddingTokens,
              query: searchQueries.join('\n')
            }
          : undefined
      };
    }
  );
};
