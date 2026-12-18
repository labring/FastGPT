import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { useModelDefault } from '@/web/core/ai/model/useModelDefault';

/**
 * 统一判断跨 Embedding 模型知识库检索是否会触发自动默认重排。
 *
 * `DatasetSelectModal`、`DatasetParamsModal` 与 `SearchParamsTip` 共用同一口径：
 * - 仅在启用展示、未显式开启重排、存在 >=2 种不同 Embedding 模型且非 `fullTextRecall` 时才按需查默认重排模型；
 * - 支持可选 `hasDefaultRerankModel` 覆写（便于单测与上层透传），省略时通过 `useModelDefault` 读取真实模型目录。
 */
export const useAutoRerankAvailability = ({
  hasMultiEmbeddingModels,
  searchMode,
  usingReRank = false,
  enabled = true,
  hasDefaultRerankModel
}: {
  hasMultiEmbeddingModels: boolean;
  searchMode?: `${DatasetSearchModeEnum}`;
  usingReRank?: boolean;
  /** 上层是否满足展示自动重排的前置条件（如非空目录或存在重排开关区域）。 */
  enabled?: boolean;
  hasDefaultRerankModel?: boolean;
}) => {
  const isCandidate =
    enabled &&
    !usingReRank &&
    hasMultiEmbeddingModels &&
    searchMode !== DatasetSearchModeEnum.fullTextRecall;

  const { model: defaultRerankModel } = useModelDefault({
    enabled: isCandidate && hasDefaultRerankModel === undefined,
    modelType: ModelTypeEnum.rerank
  });

  const effectiveHasDefaultRerankModel = hasDefaultRerankModel ?? Boolean(defaultRerankModel);

  return {
    hasDefaultRerankModel: effectiveHasDefaultRerankModel,
    isAutoReRank: isCandidate && effectiveHasDefaultRerankModel
  };
};
