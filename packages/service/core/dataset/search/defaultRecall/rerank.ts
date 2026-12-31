import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { normalizeRerankCandidateNum } from '@fastgpt/global/core/dataset/search/utils';
import { formatMediaChunkContextText } from '@fastgpt/global/core/dataset/utils';
import { concatWeightedRecallLists, removeDuplicateSearchResults } from './result';
import { rerankDatasetWithSynonyms } from '../../synonym/rerank';
import { trackDatasetRerankPerf } from '../../../../common/opsPerf/datasetSearch';

const datasetDataReRank = async ({
  rerankModel,
  data,
  query,
  teamId,
  onSynonymRerankResult,
  onUsage,
  stopSignal
}: {
  rerankModel?: RerankModelDataType;
  data: SearchDataResponseItemType[];
  query: string;
  teamId: string;
  onSynonymRerankResult?: (result: { triggered: boolean; failed: boolean }) => void;
  onUsage?: (inputTokens: number) => void;
  stopSignal?: AbortSignal;
}): Promise<{
  results: SearchDataResponseItemType[];
  inputTokens: number;
}> => {
  // 归集器接收累计值。基线和同义词各批成功即登记，避免后续异常或取消丢失用量。
  let completedTokens = 0;
  const { results, inputTokens } = await rerankDatasetWithSynonyms({
    onBatchUsage: (tokens) => {
      completedTokens += tokens;
      onUsage?.(completedTokens);
    },
    model: rerankModel,
    teamId,
    query,
    stopSignal,
    documents: data.map((item) => ({
      id: item.id,
      datasetId: String(item.datasetId),
      text: `${formatMediaChunkContextText({ q: item.q, metadata: item.metadata })}\n${item.a}`.trim()
    })),
    onSynonymRerankResult
  });

  if (results.length === 0) {
    return Promise.reject('Rerank error');
  }

  // add new score to data
  const mergeResult = results
    .map((item, index) => {
      const target = data.find((dataItem) => dataItem.id === item.id);
      if (!target) return null;
      const score = item.score || 0;

      return {
        ...target,
        score: [{ type: SearchScoreTypeEnum.reRank, value: score, index }]
      };
    })
    .filter(Boolean) as SearchDataResponseItemType[];

  return {
    results: mergeResult,
    inputTokens
  };
};

/**
 * 只对文本召回结果 rerank。图片召回仍通过 RRF 权重参与最终融合，避免图片向量结果被文本 rerank 误杀。
 */
export const reRankSearchResults = async ({
  usingReRank,
  textRecallResults,
  rerankModel,
  query,
  rerankWeight,
  rerankCandidateNum,
  teamId,
  throwOnError = false,
  onUsage,
  stopSignal
}: {
  usingReRank: boolean;
  textRecallResults: SearchDataResponseItemType[];
  rerankModel?: RerankModelDataType;
  query: string;
  rerankWeight: number;
  rerankCandidateNum?: number;
  teamId: string;
  /** 跨 Embedding 联合检索强制重排：有文本候选时重排异常必须向上传播，禁止静默降级为未重排结果。 */
  throwOnError?: boolean;
  onUsage?: (inputTokens: number) => void;
  stopSignal?: AbortSignal;
}): Promise<{
  results: SearchDataResponseItemType[];
  inputTokens: number;
  usingReRank: boolean;
}> => {
  if (!usingReRank || !query || textRecallResults.length === 0 || stopSignal?.aborted) {
    return {
      results: textRecallResults,
      inputTokens: 0,
      usingReRank: false
    };
  }

  // mixed 模式先完成 embedding/fullText 的 RRF 融合，再在这里按融合顺序截断；
  // 不能按单路 recall limit 截断，否则会丢掉另一路的互补候选。
  const candidates = removeDuplicateSearchResults(textRecallResults).slice(
    0,
    normalizeRerankCandidateNum(rerankCandidateNum)
  );
  return trackDatasetRerankPerf(
    {
      teamId,
      model: rerankModel,
      candidateCount: candidates.length
    },
    async ({ onSynonymRerankResult, recordResult, recordFallback }) => {
      try {
        const { results: reRankResults, inputTokens } = await datasetDataReRank({
          teamId,
          rerankModel,
          query,
          data: candidates,
          onSynonymRerankResult,
          onUsage,
          stopSignal
        });
        recordResult({ inputTokens });

        if (stopSignal?.aborted) {
          return {
            results: textRecallResults,
            inputTokens,
            usingReRank: false
          };
        }

        if (rerankWeight === 1) {
          return {
            results: reRankResults,
            inputTokens,
            usingReRank: true
          };
        }

        // 只融合送入重排的候选：超出部分没有重排分，会被按重排分过滤的阈值直接放行。
        return {
          results: concatWeightedRecallLists([
            { weight: 1 - rerankWeight, list: candidates },
            { weight: rerankWeight, list: reRankResults }
          ]),
          inputTokens,
          usingReRank: true
        };
      } catch (error) {
        if (stopSignal?.aborted) {
          return {
            results: textRecallResults,
            inputTokens: 0,
            usingReRank: false
          };
        }
        if (throwOnError) {
          throw error;
        }
        recordFallback();
        return {
          results: textRecallResults,
          inputTokens: 0,
          usingReRank: false
        };
      }
    }
  );
};
