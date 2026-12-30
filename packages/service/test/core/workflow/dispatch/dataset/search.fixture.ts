import type {
  DefaultSearchDatasetDataProps,
  SearchDatasetDataResponse
} from '@fastgpt/service/core/dataset/search/type';

// 成功的检索 mock 按阶段上报用量。中途失败的用例在抛错前自行上报已完成阶段。
export function reportSearchUsage(
  { onStageUsage, model }: DefaultSearchDatasetDataProps,
  result?: Partial<SearchDatasetDataResponse>
) {
  if (!onStageUsage || !result) return;
  const {
    queryExtensionResult,
    imageCaptionResult,
    embeddingUsages,
    embeddingTokens,
    reRankInputTokens
  } = result;
  if (queryExtensionResult) onStageUsage({ queryExtensionResult });
  if (imageCaptionResult) onStageUsage({ imageCaptionResult });
  if (embeddingUsages?.length) {
    onStageUsage({ embeddingUsages });
  } else if (embeddingTokens && embeddingTokens > 0 && model) {
    onStageUsage({ embeddingUsages: [{ model, inputTokens: embeddingTokens }] });
  }
  if (reRankInputTokens && reRankInputTokens > 0) onStageUsage({ reRankInputTokens });
}
