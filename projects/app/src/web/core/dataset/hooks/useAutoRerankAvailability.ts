import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  getAutoRerankAvailability,
  peekAutoRerankAvailability
} from '@/web/core/ai/model/modelData';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';

/**
 * 统一判断跨 Embedding 模型知识库检索是否会触发自动默认重排。
 *
 * `DatasetSelectModal`、`DatasetParamsModal` 与 `SearchParamsTip` 共用同一口径：
 * - 仅在启用展示、未显式开启重排、存在 >=2 种不同 Embedding 模型且非 `fullTextRecall` 时按需查模型目录；
 * - 消费服务端按「全局系统默认 Rerank 权限」计算的 `autoRerankAvailable`（与 `resolveAutoRerankModel` 口径一致），
 *   不把成员次选重排模型的默认回退结果误判为可自动重排。
 */
export const useAutoRerankAvailability = ({
  hasMultiEmbeddingModels,
  searchMode,
  usingReRank = false,
  enabled = true
}: {
  hasMultiEmbeddingModels: boolean;
  searchMode?: `${DatasetSearchModeEnum}`;
  usingReRank?: boolean;
  /** 上层是否满足展示自动重排的前置条件（如非空目录或存在重排开关区域）。 */
  enabled?: boolean;
}) => {
  const isCandidate =
    enabled &&
    !usingReRank &&
    hasMultiEmbeddingModels &&
    searchMode !== DatasetSearchModeEnum.fullTextRecall;

  const { data: queriedAutoRerankAvailable, error } = useModelQuery({
    enabled: isCandidate,
    queryKey: 'autoRerankAvailable',
    read: getAutoRerankAvailability
  });

  const hasDefaultRerankModel =
    !error &&
    Boolean(queriedAutoRerankAvailable ?? (isCandidate ? peekAutoRerankAvailability() : undefined));

  return {
    hasDefaultRerankModel,
    isAutoReRank: isCandidate && hasDefaultRerankModel
  };
};
