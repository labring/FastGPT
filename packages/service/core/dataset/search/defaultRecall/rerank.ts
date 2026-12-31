import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { normalizeRerankCandidateNum } from '@fastgpt/global/core/dataset/search/utils';
import { formatMediaChunkContextText } from '@fastgpt/global/core/dataset/utils';
import { concatWeightedRecallLists, removeDuplicateSearchResults } from './result';
import { rerankDatasetWithSynonyms } from '../../synonym/rerank';
import { trackDatasetRerankPerf } from '../../../../common/opsPerf/datasetSearch';

const toRerankDocument = ({ id, datasetId, q, a, metadata }: SearchDataResponseItemType) => ({
  id,
  datasetId: String(datasetId),
  text: `${formatMediaChunkContextText({ q, metadata })}\n${a}`.trim()
});

/** 恢复原召回项和重排名次。模型返回的索引已经在重排层映射为原文 ID。 */
const applyRerankScores = (
  candidates: SearchDataResponseItemType[],
  scores: { id: string; score?: number }[]
): SearchDataResponseItemType[] => {
  const byId = new Map<string, SearchDataResponseItemType>();
  for (const item of candidates) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return scores.flatMap(({ id, score }, index) => {
    const item = byId.get(id);
    if (!item) return [];
    return [{ ...item, score: [{ type: SearchScoreTypeEnum.reRank, value: score ?? 0, index }] }];
  });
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
  const fallback = (inputTokens = 0) => ({
    results: textRecallResults,
    inputTokens,
    usingReRank: false
  });
  if (!usingReRank || !query || textRecallResults.length === 0 || stopSignal?.aborted) {
    return fallback();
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
      let inputTokens = 0;
      try {
        const { results } = await rerankDatasetWithSynonyms({
          teamId,
          model: rerankModel,
          query,
          documents: candidates.map(toRerankDocument),
          onSynonymRerankResult,
          onUsage: (tokens) => {
            inputTokens = tokens;
            onUsage?.(tokens);
          },
          stopSignal
        });
        if (stopSignal?.aborted) return fallback(inputTokens);
        if (!results.length) throw new Error('Rerank error');
        recordResult({ inputTokens });

        const ranked = applyRerankScores(candidates, results);
        // 只融合送入重排的候选，避免无重排分的项绕过相似度阈值。
        return {
          results:
            rerankWeight === 1
              ? ranked
              : concatWeightedRecallLists([
                  { weight: 1 - rerankWeight, list: candidates },
                  { weight: rerankWeight, list: ranked }
                ]),
          inputTokens,
          usingReRank: true
        };
      } catch (error) {
        if (stopSignal?.aborted) return fallback(inputTokens);
        if (throwOnError) throw error;
        recordFallback();
        return fallback(inputTokens);
      }
    }
  );
};
